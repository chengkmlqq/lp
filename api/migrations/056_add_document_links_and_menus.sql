-- LP-290：双链 Wiki 关系表 + 文档管理/操作文档菜单（PostgreSQL，幂等）
-- MySQL 版见 mysql/056_add_document_links_and_menus.sql
-- 存量 documents.content 中的 [[双链]] 由启动时 backfill_document_links() 按统一解析规则幂等回填；
-- 本脚本另提供 PG 简单 [[标题]]/[[ID|别名]] 的即时回填兜底。

CREATE TABLE IF NOT EXISTS document_links (
    source_doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    target_doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    link_text VARCHAR(512) NOT NULL DEFAULT '',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT uq_document_links_pair UNIQUE (source_doc_id, target_doc_id),
    CONSTRAINT ck_document_links_no_self CHECK (source_doc_id <> target_doc_id)
);

CREATE INDEX IF NOT EXISTS ix_document_links_target_doc_id ON document_links(target_doc_id);

-- 存量文档双链回填（精确标题或 [[ID]]，跳过同名歧义；别名形式匹配原始目标）
INSERT INTO document_links (source_doc_id, target_doc_id, link_text)
SELECT DISTINCT d.id, t.id, left(btrim(link.raw_target), 512)
FROM documents d
CROSS JOIN LATERAL regexp_matches(d.content, '\[\[([^\[\]\n|]+)(?:\|[^\[\]\n]+)?\]\]', 'g') AS match(raw_targets)
CROSS JOIN LATERAL (SELECT match.raw_targets[1] AS raw_target) AS link
JOIN documents t
  ON (
      t.title = btrim(link.raw_target)
      AND (SELECT count(*) FROM documents x WHERE x.title = btrim(link.raw_target)) = 1
  )
  OR (
      btrim(link.raw_target) ~ '^[0-9]{1,10}$'
      AND t.id = btrim(link.raw_target)::integer
  )
WHERE d.id <> t.id
ON CONFLICT (source_doc_id, target_doc_id) DO NOTHING;

-- 菜单入口：权限沿用 file.read / file.manage（不要使用未注册的 document.*）
INSERT INTO menus (code, name, path, icon, parent_id, type, sort_order, status, visible, cacheable, component, permission_code)
SELECT 'admin.documents', '文档管理', '/admin/documents', 'BookOutlined', NULL, 'menu', 56, 'enabled', TRUE, FALSE, NULL, 'file.read'
WHERE NOT EXISTS (SELECT 1 FROM menus WHERE code = 'admin.documents');

INSERT INTO menus (code, name, path, icon, parent_id, type, sort_order, status, visible, cacheable, component, permission_code)
SELECT 'admin.docs_view', '操作文档', '/admin/docs-view', 'FileTextOutlined', NULL, 'menu', 57, 'enabled', TRUE, FALSE, NULL, 'file.read'
WHERE NOT EXISTS (SELECT 1 FROM menus WHERE code = 'admin.docs_view');

INSERT INTO role_menus (role_id, menu_id)
SELECT r.id, m.id
FROM roles r
JOIN menus m ON m.code IN ('admin.documents', 'admin.docs_view')
WHERE r.code = 'admin'
  AND NOT EXISTS (
    SELECT 1 FROM role_menus rm WHERE rm.role_id = r.id AND rm.menu_id = m.id
  );
