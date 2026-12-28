export interface DocumentChapter {
  id: number;
  name: string;
  description: string | null;
  parent_id: number | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface DocumentChapterTreeItem extends DocumentChapter {
  children: DocumentChapterTreeItem[];
  documents: Document[];
}

export interface DocumentChapterListResponse {
  items: DocumentChapter[];
  total: number;
}

export interface DocumentChapterCreateRequest {
  name: string;
  description?: string | null;
  parent_id?: number | null;
  sort_order?: number;
}

export interface DocumentChapterUpdateRequest {
  name?: string;
  description?: string | null;
  parent_id?: number | null;
  sort_order?: number;
}

export interface DocumentLink {
  source_doc_id: number;
  target_doc_id: number;
  link_text: string;
  source_title: string;
  target_title: string;
  created_at: string;
}

export interface DocumentTitleItem {
  id: number;
  title: string;
  status: "draft" | "published";
}

export interface DocumentTitleListResponse {
  items: DocumentTitleItem[];
}

export interface DocumentGraphNode {
  id: number;
  title: string;
  status: "draft" | "published";
  distance: number;
  relation: "center" | "outgoing" | "backlink" | "both";
  via: string[];
}

export interface DocumentGraphEdge {
  source_doc_id: number;
  target_doc_id: number;
  source_title: string;
  target_title: string;
  link_text: string;
  distance: number;
}

export interface DocumentGraphResponse {
  center: DocumentGraphNode;
  nodes: DocumentGraphNode[];
  edges: DocumentGraphEdge[];
}

export interface Document {
  id: number;
  title: string;
  content: string;
  chapter_id: number | null;
  sort_order: number;
  status: "draft" | "published";
  created_at: string;
  updated_at: string;
  outgoing_links?: DocumentLink[];
  backlinks?: DocumentLink[];
}

export interface DocumentListResponse {
  items: Document[];
  total: number;
}

export interface DocumentCreateRequest {
  title: string;
  content: string;
  chapter_id?: number | null;
  sort_order?: number;
  status?: "draft" | "published";
}

export interface DocumentUpdateRequest {
  title?: string;
  content?: string;
  chapter_id?: number | null;
  sort_order?: number;
  status?: "draft" | "published";
}
