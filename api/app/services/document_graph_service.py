"""双链知识图谱查询与面向大模型的知识上下文检索。

检索策略（不引入向量库）：
1. 仅扫描 ``status='published'`` 文档，按问题关键词对标题/正文打分得到种子文档；
2. 沿 ``document_links``（含出链与反链）做 1~2 跳图扩展，收集关联已发布文档与关系说明；
3. 按相关度与关系距离排序，受最大文档数、单篇截断长度、最大跳数、总长度预算约束；
4. 无匹配时返回空上下文，不影响原有问答链路。
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import re
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models.document import Document, DocumentLink
from ..schemas.document import (
    DocumentGraphEdge,
    DocumentGraphNode,
    DocumentGraphResponse,
)

CJK_RE = re.compile(r"[\u4e00-\u9fff]+")
WORD_RE = re.compile(r"[a-z0-9_.\-]{2,}")
STOPWORDS = frozenset(
    {
        "什么", "怎么", "如何", "哪些", "哪个", "请问", "一下", "介绍", "说明",
        "关于", "对于", "以及", "可以", "是否", "为什么", "有没有", "需要",
        "吗", "呢", "啊", "吧", "的", "了", "是", "在", "和", "与", "及", "或",
        "the", "and", "for", "how", "what", "why", "are", "you", "please",
    }
)
MIN_MATCH_SCORE = 2.0


@dataclass(frozen=True)
class KnowledgeBudget:
    max_docs: int = 5
    max_chars_per_doc: int = 1200
    max_hops: int = 2
    max_context_chars: int = 6000
    seed_limit: int = 3


@dataclass
class KnowledgeContext:
    text: str = ""
    documents: list[dict[str, Any]] = field(default_factory=list)
    relations: list[str] = field(default_factory=list)
    cited_titles: list[str] = field(default_factory=list)

    @property
    def is_empty(self) -> bool:
        return not self.documents


def extract_keywords(question: str) -> list[str]:
    """从用户问题中提取中文 2/3-gram 与英文单词作为检索词。"""
    text = (question or "").lower()
    tokens: list[str] = []
    for run in CJK_RE.findall(text):
        if 2 <= len(run) <= 12:
            tokens.append(run)
        for size in (2, 3):
            for idx in range(len(run) - size + 1):
                tokens.append(run[idx : idx + size])
    tokens.extend(WORD_RE.findall(text))
    return list(dict.fromkeys(token for token in tokens if token not in STOPWORDS))


def score_document(doc: Document, question: str, keywords: list[str]) -> float:
    title = (doc.title or "").casefold()
    content = (doc.content or "").casefold()
    compact_question = "".join((question or "").split()).casefold()
    score = 0.0
    if len(compact_question) >= 2:
        if compact_question in title:
            score += 12.0
        if compact_question in content:
            score += 6.0
    for keyword in keywords:
        weight = 2.0 if len(keyword) >= 4 else 1.0
        if keyword in title:
            score += weight * 2.5
        if keyword in content:
            score += weight * min(content.count(keyword), 5) * 0.4
    return score


def _load_links(db: Session) -> list[DocumentLink]:
    return list(db.scalars(select(DocumentLink)).all())


def get_document_graph(
    db: Session,
    document_id: int,
    *,
    hops: int = 1,
    published_only: bool = False,
) -> DocumentGraphResponse | None:
    """返回以指定文档为中心的 1~2 跳邻居及双链关系。"""
    center = db.get(Document, document_id)
    if center is None:
        return None

    max_hops = max(1, min(2, hops))
    documents = {
        doc.id: doc
        for doc in db.scalars(select(Document)).all()
        if not published_only or doc.status == "published"
    }
    if center.id not in documents:
        return None

    all_links = _load_links(db)
    adjacency: dict[int, list[tuple[int, DocumentLink, str]]] = {}
    for link in all_links:
        if link.source_doc_id not in documents or link.target_doc_id not in documents:
            continue
        adjacency.setdefault(link.source_doc_id, []).append(
            (link.target_doc_id, link, "outgoing")
        )
        adjacency.setdefault(link.target_doc_id, []).append(
            (link.source_doc_id, link, "backlink")
        )

    distances: dict[int, int] = {center.id: 0}
    relations: dict[int, set[str]] = {}
    via_titles: dict[int, list[str]] = {}
    edge_distance: dict[tuple[int, int], int] = {}
    frontier = {center.id}

    for hop in range(1, max_hops + 1):
        next_frontier: set[int] = set()
        for current_id in sorted(frontier):
            for neighbor_id, link, direction in adjacency.get(current_id, []):
                pair = (link.source_doc_id, link.target_doc_id)
                if pair in edge_distance:
                    continue
                if neighbor_id in distances:
                    # 已访问节点之间若存在额外边，仍记录其关系但不扩展跳数
                    if neighbor_id != center.id:
                        relations.setdefault(neighbor_id, set()).add(direction)
                        edge_distance[pair] = 0
                    continue
                distances[neighbor_id] = hop
                relations.setdefault(neighbor_id, set()).add(direction)
                via_titles.setdefault(neighbor_id, []).append(documents[current_id].title)
                edge_distance[pair] = hop
                next_frontier.add(neighbor_id)
        frontier = next_frontier

    center_node = DocumentGraphNode(
        id=center.id,
        title=center.title,
        status=center.status,
        distance=0,
        relation="center",
    )
    nodes = [center_node]
    for doc_id, distance in sorted(distances.items(), key=lambda item: (item[1], item[0])):
        if doc_id == center.id:
            continue
        doc = documents[doc_id]
        rel_set = relations.get(doc_id, set())
        relation = (
            "both"
            if rel_set == {"outgoing", "backlink"}
            else next(iter(rel_set)) if rel_set else "outgoing"
        )
        nodes.append(
            DocumentGraphNode(
                id=doc.id,
                title=doc.title,
                status=doc.status,
                distance=distance,
                relation=relation,  # type: ignore[arg-type]
                via=via_titles.get(doc_id, []),
            )
        )

    edges = [
        DocumentGraphEdge(
            source_doc_id=link.source_doc_id,
            target_doc_id=link.target_doc_id,
            source_title=documents[link.source_doc_id].title,
            target_title=documents[link.target_doc_id].title,
            link_text=link.link_text,
            distance=edge_distance[(link.source_doc_id, link.target_doc_id)],
        )
        for link in all_links
        if (link.source_doc_id, link.target_doc_id) in edge_distance
    ]
    return DocumentGraphResponse(center=center_node, nodes=nodes, edges=edges)


def resolve_budget(db: Session, budget: KnowledgeBudget | None = None) -> KnowledgeBudget:
    """允许通过 ai_chat.knowledge_* 系统参数调整预算，缺省使用默认值。"""
    if budget is not None:
        return budget
    from ..services.system_param_service import get_system_param_by_key  # noqa: PLC0415

    def _int_param(key: str, default: int, minimum: int, maximum: int) -> int:
        param = get_system_param_by_key(db, key)
        if not param or param.status != "enabled":
            return default
        try:
            return max(minimum, min(maximum, int(str(param.param_value).strip())))
        except (TypeError, ValueError):
            return default

    return KnowledgeBudget(
        max_docs=_int_param("ai_chat.knowledge_max_docs", 5, 1, 20),
        max_chars_per_doc=_int_param("ai_chat.knowledge_max_chars_per_doc", 1200, 100, 10000),
        max_hops=_int_param("ai_chat.knowledge_max_hops", 2, 1, 2),
        max_context_chars=_int_param("ai_chat.knowledge_max_context_chars", 6000, 500, 30000),
        seed_limit=_int_param("ai_chat.knowledge_seed_limit", 3, 1, 10),
    )


def build_knowledge_context(
    db: Session,
    question: str,
    *,
    budget: KnowledgeBudget | None = None,
) -> KnowledgeContext:
    """按关键词命中 + 1~2 跳双链扩展构造结构化知识上下文。"""
    cfg = resolve_budget(db, budget)
    question = (question or "").strip()
    if not question or cfg.max_docs <= 0:
        return KnowledgeContext()

    published = [
        doc
        for doc in db.scalars(select(Document).where(Document.status == "published")).all()
    ]
    if not published:
        return KnowledgeContext()

    keywords = extract_keywords(question)
    if not keywords:
        return KnowledgeContext()

    scores = {
        doc.id: score_document(doc, question, keywords)
        for doc in published
    }
    seeds = sorted(
        [doc for doc in published if scores[doc.id] >= MIN_MATCH_SCORE],
        key=lambda doc: (-scores[doc.id], doc.id),
    )[: max(1, cfg.seed_limit)]
    if not seeds:
        return KnowledgeContext()

    by_id = {doc.id: doc for doc in published}
    all_links = _load_links(db)
    adjacency: dict[int, list[tuple[int, DocumentLink]]] = {}
    for link in all_links:
        if link.source_doc_id not in by_id or link.target_doc_id not in by_id:
            continue
        adjacency.setdefault(link.source_doc_id, []).append((link.target_doc_id, link))
        adjacency.setdefault(link.target_doc_id, []).append((link.source_doc_id, link))

    # 从种子出发做双向 1~2 跳扩展；距离相同按相关度排序，草稿天然被排除。
    distances: dict[int, int] = {doc.id: 0 for doc in seeds}
    frontier = [doc.id for doc in seeds]
    for hop in range(1, max(1, cfg.max_hops) + 1):
        next_frontier: list[int] = []
        for current_id in frontier:
            for neighbor_id, _ in adjacency.get(current_id, []):
                if neighbor_id in distances:
                    continue
                distances[neighbor_id] = hop
                next_frontier.append(neighbor_id)
        frontier = next_frontier

    selected_ids = [
        doc.id
        for doc in sorted(
            (by_id[doc_id] for doc_id in distances),
            key=lambda doc: (distances[doc.id], -scores[doc.id], doc.id),
        )[: cfg.max_docs]
    ]
    selected_set = set(selected_ids)
    ordered_docs = [by_id[doc_id] for doc_id in selected_ids]

    relation_lines: list[str] = []
    seen_relations: set[tuple[int, int]] = set()
    for link in all_links:
        if link.source_doc_id not in selected_set or link.target_doc_id not in selected_set:
            continue
        pair = (link.source_doc_id, link.target_doc_id)
        if pair in seen_relations:
            continue
        seen_relations.add(pair)
        relation_lines.append(
            f"- 《{by_id[link.source_doc_id].title}》 → "
            f"[[{link.link_text}]] → 《{by_id[link.target_doc_id].title}》"
        )

    header = (
        "## LP 平台知识文档上下文\n"
        "回答时请优先依据以下已发布知识文档及其关联关系，并在回答中标注引用的文档标题"
        "（如《文档标题》）；若文档未覆盖，请如实说明，不要编造。\n"
    )
    used = len(header)
    sections: list[str] = []
    included: list[dict[str, Any]] = []
    for doc in ordered_docs:
        if used >= cfg.max_context_chars:
            break
        remaining = cfg.max_context_chars - used
        content = (doc.content or "").strip()
        max_len = min(cfg.max_chars_per_doc, remaining)
        excerpt = content[:max_len]
        truncated = "…（已截断）" if len(content) > max_len else ""
        section = (
            f"### 《{doc.title}》（ID: {doc.id}，相关度: {scores[doc.id]:.1f}，"
            f"距离: {distances[doc.id]} 跳）\n{excerpt}{truncated}\n"
        )
        if len(section) > remaining:
            section = section[:remaining]
        sections.append(section)
        used += len(section)
        included.append(
            {
                "id": doc.id,
                "title": doc.title,
                "excerpt": excerpt,
                "score": round(scores[doc.id], 2),
                "distance": distances[doc.id],
            }
        )

    relation_text = ""
    if relation_lines and used < cfg.max_context_chars:
        remaining = cfg.max_context_chars - used
        block = "### 文档间双链关系\n" + "\n".join(relation_lines) + "\n"
        relation_text = block[:remaining]
        used += len(relation_text)
        kept_relations = relation_text.splitlines()[1:]
    else:
        kept_relations = []

    text = header + "\n".join(sections) + ("\n" + relation_text if relation_text else "")
    return KnowledgeContext(
        text=text,
        documents=included,
        relations=kept_relations,
        cited_titles=[item["title"] for item in included],
    )


def format_knowledge_tool_result(context: KnowledgeContext) -> str:
    if context.is_empty:
        return "未找到匹配的已发布知识文档。"
    titles = "、".join(f"《{title}》" for title in context.cited_titles)
    return f"命中知识文档：{titles}\n\n{context.text}"


def format_related_docs_tool_result(
    db: Session,
    document_id: int,
    *,
    hops: int = 1,
) -> str:
    graph = get_document_graph(db, document_id, hops=hops, published_only=True)
    if graph is None:
        return "未找到指定的已发布知识文档。"
    if len(graph.nodes) <= 1:
        return f"《{graph.center.title}》暂无关联的已发布知识文档。"
    lines = [f"以《{graph.center.title}》为中心（{hops} 跳）："]
    for node in graph.nodes[1:]:
        lines.append(f"- {node.distance} 跳 / {node.relation}：《{node.title}》")
    for edge in graph.edges:
        lines.append(
            f"- 关系：《{edge.source_title}》 → [[{edge.link_text}]] → 《{edge.target_title}》"
        )
    return "\n".join(lines)
