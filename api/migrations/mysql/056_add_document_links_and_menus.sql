-- LP-290：双链 Wiki 关系表 + 文档管理/操作文档菜单（MySQL，幂等）
-- PG 版见 ../056_add_document_links_and_menus.sql
-- 存量 documents.content 中的 [[双链]] 由启动时 backfill_document_links() 按统一解析规则幂等回填
-- （MySQL 8 缺少可移植的正则子串函数，故统一由后端 Python 解析器回填，避免方言差异）。

CREATE TABLE IF NOT EXISTS document_links (
    source_doc_id INT NOT NULL,
    target_doc_id INT NOT NULL,
    link_text VARCHAR(512) NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (source_doc_id, target_doc_id),
    UNIQUE KEY uq_document_links_pair (source_doc_id, target_doc_id),
    KEY ix_document_links_target_doc_id (target_doc_id),
    CONSTRAINT fk_document_links_source FOREIGN KEY (source_doc_id) REFERENCES documents(id) ON DELETE CASCADE,
    CONSTRAINT fk_document_links_target FOREIGN KEY (target_doc_id) REFERENCES documents(id) ON DELETE CASCADE,
    CONSTRAINT ck_document_links_no_self CHECK (source_doc_id <> target_doc_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 菜单入口：权限沿用 file.read / file.manage（不要使用未注册的 document.*）
INSERT INTO menus (code, name, path, icon, parent_id, type, sort_order, status, visible, cacheable, component, permission_code)
SELECT 'admin.documents', '文档管理', '/admin/documents', 'BookOutlined', NULL, 'menu', 56, 'enabled', TRUE, FALSE, NULL, 'file.read'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM menus WHERE code = 'admin.documents');

INSERT INTO menus (code, name, path, icon, parent_id, type, sort_order, status, visible, cacheable, component, permission_code)
SELECT 'admin.docs_view', '操作文档', '/admin/docs-view', 'FileTextOutlined', NULL, 'menu', 57, 'enabled', TRUE, FALSE, NULL, 'file.read'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM menus WHERE code = 'admin.docs_view');

INSERT INTO role_menus (role_id, menu_id)
SELECT r.id, m.id
FROM roles r
JOIN menus m ON m.code IN ('admin.documents', 'admin.docs_view')
WHERE r.code = 'admin'
  AND NOT EXISTS (
    SELECT 1 FROM role_menus rm WHERE rm.role_id = r.id AND rm.menu_id = m.id
  );
