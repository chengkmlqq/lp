from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from sqlalchemy import bindparam, text
from ..core.database import DIALECT_IS_MYSQL, dialect_text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

# 按钮级细粒度码 → 其所属模块 manage 码（含 manage 即含全部细码，老角色免重配）
MANAGE_IMPLIED_PERMISSIONS: dict[str, set[str]] = {
    "line.manage": {"line.create", "line.update", "line.delete", "line.import", "line.export", "line.map"},
    "tower.manage": {"tower.create", "tower.update", "tower.delete", "tower.import", "tower.export"},
    "system_param.manage": {"system_param.runtime"},
}

# Keep this list aligned with runtime permission checks used by API endpoints.
DEFAULT_ADMIN_PERMISSION_CODES: set[str] = {
    "user.read",
    "user.write",
    "user.manage",
    "role.read",
    "role.manage",
    "menu.read",
    "menu.manage",
    "system_param.read",
    "system_param.manage",
    "system_param.runtime",
    "admin.system_message",
    "file.read",
    "file.manage",
    "line.read",
    "line.manage",
    "tower.read",
    "tower.manage",
    "tower_model.read",
    "tower_model.manage",
    "lightning.read",
    "lightning.manage",
    "wind_farm_calc.read",
    "wind_farm_calc.manage",
    "wind_turbine_calc.read",
    "wind_turbine_calc.manage",
    "elevation.read",
    "elevation.manage",
    "atp.read",
    "atp.manage",
    "atp.run",
    "celery.read",
    "celery.manage",
    # 按钮级细码（首批 4 页面；admin 全含）
    "line.create",
    "line.update",
    "line.delete",
    "line.import",
    "line.export",
    "line.map",
    "tower.create",
    "tower.update",
    "tower.delete",
    "tower.import",
    "tower.export",
    "fl.create",
    "fl.start",
    "fl.cancel",
    "fl.delete",
    "fl.export",
    "fault.create",
    "fault.delete",
}

ADMIN_ROLE_IDS = {
    "admin",
    "sys_mgr",
    "sysadmin",
    "administrator",
}

DISABLED_MENU_CODES: set[str] = {
    "dashboard",
    "admin.wxapp",
    "admin.inbox",
    "admin.code_review",
    "admin.git_desktop",
    "admin.agent",
    "admin.mcp_server",
    "admin.requirements",
    "admin.schedule",
    "admin.mindmap",
    "admin.mermaid_mgr",
    "admin.api_tester",
    "admin.orchestration",
    "admin.mdresolve",
    "admin.data_query",
    "admin.hot_search",
    "admin.filedetector",
    "admin.baidu_pan",
    "admin.tag",
    "admin.knowledge_point_mgr",
    "admin.question_bank",
    "admin.cron_task_mgr",
    "admin.todos",
    "admin.job_mgr",
    "admin.jwt_generator",
    "admin.queue_mgr",
    "admin.knowledge_mastery",
}

MENU_CODE_PERMISSION_MAP: dict[str, set[str]] = {
    # quiz legacy menu codes
    "user_mgr": {"user.read", "user.manage"},
    "role_mgr": {"role.read", "role.manage"},
    "menu_mgr": {"menu.read", "menu.manage"},
    "sys_mgr": {"menu.read", "menu.manage"},
    # fquiz menu codes
    "admin.users": {"user.read", "user.manage"},
    "admin.roles": {"role.read", "role.manage"},
    "admin.menus": {"menu.read", "menu.manage"},
    "admin.system_params": {"system_param.read", "system_param.manage"},
    "admin.system_message": {"admin.system_message"},
    "admin.power_lines": {"line.read", "line.manage"},
    "admin.fl_analysis": {"line.read", "line.manage"},
    "admin.files": {"file.read", "file.manage"},
    "admin.documents": {"file.read", "file.manage"},
    "admin.docs_view": {"file.read", "file.manage"},
    "admin.elevation": {"elevation.read", "elevation.manage"},
    "admin.tower_models": {"tower_model.read", "tower_model.manage"},
    "admin.workers": {"celery.read", "celery.manage"},
    "admin.task_monitor": {"celery.read", "celery.manage"},
    "admin.scheduled_tasks": {"celery.read", "celery.manage"},
    "admin.atp_models": {"atp.read", "atp.manage", "atp.run"},
    "admin.atp_param_templates": {"atp.read", "atp.manage"},
    "admin.atp_params": {"atp.read", "atp.manage"},
    "admin.fault_recurrence": {"line.read", "line.manage", "tower.read", "tower.manage"},
    "admin.lightning_currents": {"lightning.read", "lightning.manage"},
    "admin.lightning_distribution": {"lightning.read", "lightning.manage"},
    "admin.lightning_retrofit": {"lightning.read", "lightning.manage"},
}

SYNTHETIC_LEGACY_MENU_ROWS: list[dict[str, Any]] = [
    {
        "menu_id": "admin.workers",
        "menu_name": "admin.workers",
        "menu_label": "Worker监控",
        "menu_type": "MENU",
        "parent_id": None,
        "url": "/admin/workers",
        "menu_icon": "DeploymentUnitOutlined",
        "seq": 53,
        "state": "ENABLED",
    },
    {
        "menu_id": "admin.tower_models",
        "menu_name": "admin.tower_models",
        "menu_label": "杆塔模型管理",
        "menu_type": "MENU",
        "parent_id": None,
        "url": "/admin/tower-models",
        "menu_icon": "Apartment",
        "seq": 56,
        "state": "ENABLED",
    },
    {
        "menu_id": "admin.files",
        "menu_name": "admin.files",
        "menu_label": "文件管理",
        "menu_type": "MENU",
        "parent_id": None,
        "url": "/admin/files",
        "menu_icon": "FolderTree",
        "seq": 57,
        "state": "ENABLED",
    },
    {
        "menu_id": "admin.elevation",
        "menu_name": "admin.elevation",
        "menu_label": "高程数据管理",
        "menu_type": "MENU",
        "parent_id": None,
        "url": "/admin/elevation",
        "menu_icon": "Database",
        "seq": 58,
        "state": "ENABLED",
    },
    {
        "menu_id": "admin.task_monitor",
        "menu_name": "admin.task_monitor",
        "menu_label": "任务监控",
        "menu_type": "MENU",
        "parent_id": None,
        "url": "/admin/task-monitor",
        "menu_icon": "RadarChart",
        "seq": 54,
        "state": "ENABLED",
    },
    {
        "menu_id": "admin.scheduled_tasks",
        "menu_name": "admin.scheduled_tasks",
        "menu_label": "定时任务管理",
        "menu_type": "MENU",
        "parent_id": None,
        "url": "/admin/scheduled-tasks",
        "menu_icon": "CalendarClock",
        "seq": 55,
        "state": "ENABLED",
    },
    {
        "menu_id": "admin.atp_models",
        "menu_name": "admin.atp_models",
        "menu_label": "ATP模型管理",
        "menu_type": "MENU",
        "parent_id": None,
        "url": "/admin/atp-models",
        "menu_icon": "Experiment",
        "seq": 56,
        "state": "ENABLED",
    },
    {
        "menu_id": "admin.fault_recurrence",
        "menu_name": "admin.fault_recurrence",
        "menu_label": "故障复现",
        "menu_type": "MENU",
        "parent_id": None,
        "url": "/admin/fault-recurrence",
        "menu_icon": "Experiment",
        "seq": 50,
        "state": "ENABLED",
    },
]

LEGACY_URL_PATH_MAP = {
    "user": "/admin/users",
    "role": "/admin/roles",
    "menu": "/admin/menus",
}


@dataclass(frozen=True)
class UserAuthorization:
    role_codes: set[str]
    permission_codes: set[str]


def normalize_user_status(raw_status: str | None) -> str:
    state = (raw_status or "").strip().upper()
    if state in {"ENABLED", "ACTIVE", "1", "TRUE"}:
        return "active"
    if state in {"DISABLED", "INACTIVE", "0", "FALSE"}:
        return "disabled"
    return "disabled" if not state else raw_status.strip().lower()


def is_user_enabled(raw_status: str | None) -> bool:
    return normalize_user_status(raw_status) == "active"


def get_user_authorization(db: Session, user_id: str) -> UserAuthorization:
    role_rows = _load_legacy_roles(db, user_id)
    if not role_rows:
        # Fallback for non-legacy tables.
        role_rows = _load_modern_roles(db, user_id)
    return _build_authorization(db, user_id, role_rows)


def get_user_authorizations_batch(db: Session, user_ids: list[str]) -> dict[str, UserAuthorization]:
    """批量解析多个用户的角色/权限（2026-10-02 性能优化）。

    ``serialize_user`` 逐用户走 ``get_user_authorization`` 时，每个用户约 4-7 次
    DB 查询（表存在性探测 + 角色 + 权限），用户列表页 N 个用户线性放大
    （实测 4 用户 /users 列表 390-640ms）。本函数一次 IN 查询全部角色，
    表探测经 ``_legacy_table_exists`` 会话缓存后仅首次探测，权限加载沿用
    已 IN 优化的菜单关联查询，将总查询数从 O(N×7) 降到 O(1 + N×2)。
    """
    user_ids = list(dict.fromkeys(uid for uid in (user_ids or []) if uid))
    if not user_ids:
        return {}

    role_rows_map: dict[str, list[tuple[str, str | None, str | None]]] = {uid: [] for uid in user_ids}
    legacy_ok = _legacy_table_exists(db, "user_role_rela") and _legacy_table_exists(db, "user_role")
    if legacy_ok:
        stmt = dialect_text(
            """
            SELECT urr.user_id AS user_id, ur.id AS role_id, ur.name AS role_name, ur.state AS role_state
            FROM user_role_rela urr
            JOIN user_role ur ON ur.id = urr.role_id
            WHERE urr.user_id IN :user_ids
            """
        ).bindparams(bindparam("user_ids", expanding=True))
        try:
            rows = db.execute(stmt, {"user_ids": user_ids}).mappings().all()
        except SQLAlchemyError:
            _rollback_safely(db)
            rows = []
        for row in rows:
            uid = str(row.get("user_id") or "")
            if uid in role_rows_map:
                role_rows_map[uid].append((row.get("role_id"), row.get("role_name"), row.get("role_state")))
    else:
        # Fallback: 现代表 User.roles 批量 joinedload
        try:
            from sqlalchemy import select
            from sqlalchemy.orm import joinedload

            from ..models.rbac import Role as _Role  # noqa: F401
            from ..models.user import User

            users = db.execute(
                select(User).options(joinedload(User.roles)).where(User.id.in_(user_ids))
            ).unique().scalars().all()
        except SQLAlchemyError:
            _rollback_safely(db)
            users = []
        for user in users:
            role_rows_map.setdefault(user.id, []).extend(
                (
                    str(getattr(role, "code", None) or getattr(role, "id", "")),
                    getattr(role, "name", None),
                    getattr(role, "state", "ENABLED"),
                )
                for role in user.roles
            )

    return {uid: _build_authorization(db, uid, role_rows_map.get(uid, [])) for uid in user_ids}


def _build_authorization(
    db: Session,
    user_id: str,
    role_rows: list[tuple[str, str | None, str | None]],
) -> UserAuthorization:
    """由角色行构造 UserAuthorization（get_user_authorization 与批量版共用）。"""
    enabled_roles: list[tuple[str, str | None]] = []
    for role_id, role_name, role_state in role_rows:
        normalized_id = (role_id or "").strip()
        if not normalized_id:
            continue
        if role_state is not None and not _is_role_enabled(role_state):
            continue
        enabled_roles.append((normalized_id, role_name))

    role_codes = {role_id for role_id, _ in enabled_roles}
    is_admin = any(_is_admin_role(role_id, role_name) for role_id, role_name in enabled_roles)
    if not is_admin and not role_codes and _is_builtin_admin_user_id(user_id):
        is_admin = True
    if not is_admin and not role_codes and _should_apply_default_user_role_fallback(db):
        role_codes.add("user")
    if is_admin:
        role_codes.add("admin")

    permission_codes: set[str] = set()
    if is_admin:
        permission_codes.update(DEFAULT_ADMIN_PERMISSION_CODES)
    elif role_codes:
        # 菜单绑定即授予页面访问码/按钮码（menus.permission_code 优先，老数据走静态映射）
        permission_codes.update(_load_legacy_permissions(db, role_codes))
        # 直接授予的权限码（现代表 role_permissions；legacy 角色一般不写此项）
        permission_codes.update(_load_modern_permissions(db, role_codes))
        # manage 隐含全部细码（老角色仅有 manage 也能自动获得按钮权限）
        for manage_code, implied in MANAGE_IMPLIED_PERMISSIONS.items():
            if manage_code in permission_codes:
                permission_codes.update(implied)

    return UserAuthorization(role_codes=role_codes, permission_codes=permission_codes)


def _is_builtin_admin_user_id(user_id: str) -> bool:
    normalized = user_id.strip().lower()
    return normalized in {"admin", "administrator", "root", "sysadmin"}


def _should_apply_default_user_role_fallback(db: Session) -> bool:
    # Compatibility fallback: some legacy dumps contain user/role/menu tables
    # but miss the user_role_rela mapping table used by the old auth queries.
    if _legacy_user_role_relation_exists(db):
        return False
    if _legacy_user_role_exists(db):
        return True
    return _modern_user_role_exists(db)


def _legacy_user_role_relation_exists(db: Session) -> bool:
    try:
        if DIALECT_IS_MYSQL:
            # MySQL 无 to_regclass：查 information_schema 判定表存在
            result = db.scalar(
                text(
                    "SELECT COUNT(*) FROM information_schema.tables "
                    "WHERE table_schema = DATABASE() AND table_name = 'user_role_rela'"
                )
            )
        else:
            result = db.scalar(text("SELECT to_regclass('public.user_role_rela')"))
    except SQLAlchemyError:
        _rollback_safely(db)
        return True
    return bool(result)


def _legacy_user_role_exists(db: Session) -> bool:
    try:
        result = db.scalar(
            dialect_text(
                """
                SELECT id
                FROM user_role
                WHERE id = 'user' AND UPPER(COALESCE(state, 'ENABLED')) IN ('ENABLED', 'ACTIVE', '1', 'TRUE')
                LIMIT 1
                """
            )
        )
    except SQLAlchemyError:
        _rollback_safely(db)
        return False
    return result is not None


def _modern_user_role_exists(db: Session) -> bool:
    try:
        from sqlalchemy import select

        from ..models.rbac import Role

        role_id = db.scalar(select(Role.id).where(Role.code == "user").limit(1))
    except SQLAlchemyError:
        _rollback_safely(db)
        return False
    return role_id is not None


def build_legacy_menu_tree(
    db: Session,
    *,
    role_codes: set[str] | None,
) -> list[dict[str, Any]]:
    rows = _load_legacy_menus(db)
    if not rows:
        return []

    if role_codes is not None and "admin" not in role_codes:
        allowed_menu_ids = _load_legacy_allowed_menu_ids(db, role_codes)
        if not allowed_menu_ids:
            return []
        rows = [row for row in rows if row["menu_id"] in allowed_menu_ids]
        # 2026-09-30 修复：子菜单被授权但父目录未授权时自动补父目录（仅作容器，
        # 不授权兄弟菜单），否则子菜单会挂到根目录下。与 modern _fill_ancestor_directories 一致。
        rows = _fill_legacy_ancestors(rows, db)

    # Keep only enabled menus for menu tree response.
    rows = [row for row in rows if _is_menu_enabled(row.get("state"))]
    rows = [row for row in rows if str(row.get("menu_name") or "").strip() not in DISABLED_MENU_CODES]

    rows.sort(key=lambda row: ((row.get("seq") or 0), row.get("menu_id") or ""))
    nodes: dict[str, dict[str, Any]] = {}
    roots: list[dict[str, Any]] = []
    for row in rows:
        legacy_id = str(row["menu_id"])
        menu_name = (row.get("menu_name") or legacy_id).strip()
        node: dict[str, Any] = {
            "id": legacy_id,
            "code": menu_name,
            "name": (row.get("menu_label") or menu_name).strip(),
            "path": _normalize_menu_path(row.get("url")),
            "icon": row.get("menu_icon"),
            "parent_id": (str(row.get("parent_id")) if row.get("parent_id") else None),
            "type": _normalize_menu_type(row.get("menu_type")),
            "sort_order": int(row.get("seq") or 0),
            "status": "enabled" if _is_menu_enabled(row.get("state")) else "disabled",
            "visible": True,
            "cacheable": False,
            "component": None,
            "permission_code": _primary_permission_for_menu(
                menu_name, row.get("menu_type"), row.get("menu_descr")
            ),
            "children": [],
        }
        nodes[legacy_id] = node

    for node in nodes.values():
        parent_id = node.get("parent_id")
        if parent_id and parent_id in nodes:
            nodes[parent_id]["children"].append(node)
        else:
            roots.append(node)

    _sort_menu_tree(roots)
    return roots


def _sort_menu_tree(nodes: list[dict[str, Any]]) -> None:
    nodes.sort(key=lambda item: (item["sort_order"], item["id"]))
    for node in nodes:
        children = node.get("children")
        if isinstance(children, list):
            _sort_menu_tree(children)


def _fill_legacy_ancestors(rows: list[dict[str, Any]], db: Session) -> list[dict[str, Any]]:
    """把授权子菜单的父目录链补进 rows（仅作容器，不授权兄弟菜单）。

    rows 来自 _load_legacy_menus（含 menu_id/parent_id/state/menu_name），
    补入的父目录同样带齐字段，供后续节点组装与排序使用。
    """
    if not rows:
        return rows
    by_id = {str(row["menu_id"]): row for row in rows}
    # 全量目录表（含未授权目录），用于查父
    all_rows = _load_legacy_menus(db)
    all_by_id = {str(row["menu_id"]): row for row in all_rows}
    changed = True
    while changed:
        changed = False
        for row in list(rows):
            parent_id = str(row.get("parent_id") or "")
            if not parent_id or parent_id in by_id:
                continue
            parent = all_by_id.get(parent_id)
            if not parent or not _is_menu_enabled(parent.get("state")):
                continue
            if str(parent.get("menu_name") or "").strip() in DISABLED_MENU_CODES:
                continue
            rows.append(parent)
            by_id[parent_id] = parent
            changed = True
    return rows


def _load_legacy_roles(db: Session, user_id: str) -> list[tuple[str, str | None, str | None]]:
    if not _legacy_table_exists(db, "user_role_rela") or not _legacy_table_exists(db, "user_role"):
        return []
    stmt = dialect_text(
        """
        SELECT ur.id AS role_id, ur.name AS role_name, ur.state AS role_state
        FROM user_role_rela urr
        JOIN user_role ur ON ur.id = urr.role_id
        WHERE urr.user_id = :user_id
        """
    )
    try:
        rows = db.execute(stmt, {"user_id": user_id}).mappings().all()
    except SQLAlchemyError:
        _rollback_safely(db)
        return []
    return [
        (
            str(row["role_id"]),
            row.get("role_name"),
            row.get("role_state"),
        )
        for row in rows
    ]


def _load_modern_roles(db: Session, user_id: str) -> list[tuple[str, str | None, str | None]]:
    try:
        from sqlalchemy import select
        from sqlalchemy.orm import joinedload

        # Ensure Role mapper is registered before resolving User.roles.
        from ..models.rbac import Role as _Role  # noqa: F401
        from ..models.user import User

        user = db.execute(
            select(User).options(joinedload(User.roles)).where(User.id == user_id)
        ).unique().scalar_one_or_none()
    except SQLAlchemyError:
        _rollback_safely(db)
        return []
    if not user:
        return []
    roles = []
    for role in getattr(user, "roles", []):
        role_id = str(getattr(role, "code", None) or getattr(role, "id", ""))
        role_name = getattr(role, "name", None)
        role_state = getattr(role, "state", None)
        if role_id:
            roles.append((role_id, role_name, role_state))
    return roles


def _load_legacy_permissions(db: Session, role_codes: set[str]) -> set[str]:
    """角色通过「菜单绑定」获得的权限码。

    菜单元数据统一存于 menus 表（menus.permission_code 即页面访问码/按钮码），
    角色-菜单关联存在 role_menu_rela（legacy 角色）或 role_menus（modern 角色）。
    无 permission_code 的老数据退回 MENU_CODE_PERMISSION_MAP 静态映射与 button 推断。
    """
    real_role_ids = sorted(code for code in role_codes if code != "admin")
    if not real_role_ids:
        return set()

    permission_codes: set[str] = set()
    for row in _load_menu_link_rows(db, real_role_ids):
        if not _is_menu_enabled(row.get("state")):
            continue
        menu_name = (row.get("menu_name") or "").strip()
        if menu_name in DISABLED_MENU_CODES:
            continue
        permission_codes.update(
            _permissions_for_menu(menu_name, row.get("menu_type"), row.get("menu_descr"))
        )
    return permission_codes


def _load_menu_link_rows(db: Session, role_ids: list[str]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    if _legacy_table_exists(db, "role_menu_rela"):
        # legacy 关联表：role_id 为角色码字符串，menu_id 存菜单 id::text 或 code
        stmt = dialect_text(
            """
            SELECT DISTINCT m.code AS menu_name, m.type AS menu_type, m.status AS state,
                   m.permission_code AS menu_descr
            FROM role_menu_rela rmr
            JOIN menus m ON m.id::text = rmr.menu_id OR m.code = rmr.menu_id
            WHERE rmr.role_id IN :role_ids
            """
        ).bindparams(bindparam("role_ids", expanding=True))
        try:
            rows.extend(db.execute(stmt, {"role_ids": role_ids}).mappings().all())
        except SQLAlchemyError:
            _rollback_safely(db)
    rows.extend(_load_modern_menu_link_rows(db, role_ids))
    return rows


def _load_modern_menu_link_rows(db: Session, role_ids: list[str]) -> list[dict[str, Any]]:
    if not _legacy_table_exists(db, "role_menus"):
        return []
    try:
        from sqlalchemy import select

        from ..models.rbac import Role

        modern_role_ids = db.execute(
            select(Role.id).where(Role.code.in_(role_ids))
        ).scalars().all()
    except SQLAlchemyError:
        _rollback_safely(db)
        return []
    if not modern_role_ids:
        return []
    stmt = dialect_text(
        """
        SELECT DISTINCT m.code AS menu_name, m.type AS menu_type, m.status AS state,
               m.permission_code AS menu_descr
        FROM role_menus rm
        JOIN menus m ON m.id = rm.menu_id
        WHERE rm.role_id IN :role_ids
        """
    ).bindparams(bindparam("role_ids", expanding=True))
    try:
        rows = db.execute(stmt, {"role_ids": list(modern_role_ids)}).mappings().all()
        return [dict(row) for row in rows]
    except SQLAlchemyError:
        _rollback_safely(db)
        return []


def _load_modern_permissions(db: Session, role_codes: set[str]) -> set[str]:
    real_role_ids = sorted(code for code in role_codes if code != "admin")
    if not real_role_ids:
        return set()

    try:
        from sqlalchemy import select
        from sqlalchemy.orm import joinedload

        from ..models.rbac import Role

        roles = db.execute(
            select(Role)
            .options(joinedload(Role.permissions))
            .where(Role.code.in_(real_role_ids))
        ).unique().scalars().all()
    except SQLAlchemyError:
        _rollback_safely(db)
        return set()

    return {
        permission.code
        for role in roles
        for permission in getattr(role, "permissions", [])
        if getattr(permission, "code", None)
    }


def _load_legacy_menus(db: Session) -> list[dict[str, Any]]:
    if not _legacy_table_exists(db, "menu"):
        return []
    stmt = dialect_text(
        """
        SELECT
            m.id::text AS menu_id,
            m.code AS menu_name,
            m.name AS menu_label,
            m.type AS menu_type,
            m.parent_id,
            m.path AS url,
            m.icon AS menu_icon,
            m.sort_order AS seq,
            m.status AS state,
            m.permission_code AS menu_descr
        FROM menus m
        """
    )
    try:
        rows = db.execute(stmt).mappings().all()
    except SQLAlchemyError:
        _rollback_safely(db)
        return []
    items = [dict(row) for row in rows]
    existing_codes = {str(row.get("menu_name") or "").strip() for row in items}
    for row in SYNTHETIC_LEGACY_MENU_ROWS:
        if str(row["menu_name"]) not in existing_codes:
            items.append(dict(row))
    return items


def _load_legacy_allowed_menu_ids(db: Session, role_codes: set[str]) -> set[str]:
    real_role_ids = sorted(code for code in role_codes if code != "admin")
    if not real_role_ids:
        return set()
    if not _legacy_table_exists(db, "role_menu_rela"):
        return set()

    stmt = dialect_text(
        """
        SELECT DISTINCT menu_id
        FROM role_menu_rela
        WHERE role_id IN :role_ids
        """
    ).bindparams(bindparam("role_ids", expanding=True))
    try:
        rows = db.execute(stmt, {"role_ids": real_role_ids}).all()
    except SQLAlchemyError:
        _rollback_safely(db)
        return set()
    return {str(row[0]) for row in rows}


def _rollback_safely(db: Session) -> None:
    try:
        db.rollback()
    except SQLAlchemyError:
        return


def _legacy_table_exists(db: Session, table_name: str) -> bool:
    # 2026-10-02 性能：表存在性在单请求/单任务内不变，结果缓存到 db.info（每请求新会话，
    # 会话内缓存安全）。此前 serialize_user 逐用户调用时每次重复 to_regclass（4 用户列表
    # 即 8-12 次探测），是 /users 列表 400ms 级延迟的主要来源。
    cache = db.info.setdefault("_authz_table_cache", {})
    if table_name in cache:
        return cache[table_name]
    try:
        if DIALECT_IS_MYSQL:
            # MySQL 无 to_regclass：查 information_schema 判定表存在
            result = db.scalar(
                text(
                    "SELECT COUNT(*) FROM information_schema.tables "
                    "WHERE table_schema = DATABASE() AND table_name = :table_name"
                ),
                {"table_name": table_name},
            )
        else:
            result = db.scalar(
                dialect_text("SELECT to_regclass(:table_name)"),
                {"table_name": f"public.{table_name}"},
            )
    except SQLAlchemyError:
        _rollback_safely(db)
        cache[table_name] = False
        return False
    cache[table_name] = bool(result)
    return cache[table_name]


def _is_role_enabled(raw_state: str) -> bool:
    state = raw_state.strip().upper()
    return state in {"ENABLED", "ACTIVE", "1", "TRUE"}


def _is_admin_role(role_id: str, role_name: str | None) -> bool:
    normalized_id = role_id.strip().lower()
    if normalized_id in ADMIN_ROLE_IDS:
        return True
    normalized_name = (role_name or "").strip().lower()
    return "admin" in normalized_name or "管理员" in (role_name or "")


def _is_menu_enabled(raw_state: str | None) -> bool:
    state = (raw_state or "").strip().upper()
    return state in {"ENABLED", "ACTIVE", "1", "TRUE", ""}


def _permissions_for_menu(
    menu_name: str,
    menu_type: str | None,
    permission_code: str | None = None,
) -> set[str]:
    if not menu_name:
        return set()
    # DB 权限码优先：menus.permission_code 即该菜单/按钮授予的访问码（如 line.read / line.create），
    # 与 seed/menu 管理写入的元数据一致；老数据无 permission_code 时退回静态映射与 button 推断。
    normalized_code = (permission_code or "").strip()
    if "." in normalized_code:
        return {normalized_code}
    mapped = MENU_CODE_PERMISSION_MAP.get(menu_name)
    if mapped:
        return set(mapped)
    # button 类型：menu_name 即为按钮的 permission_code（如 line.create）
    if (menu_type or "").strip().upper() == "BUTTON" or (menu_type or "").strip().lower() == "button":
        if "." in menu_name:
            return {menu_name}
    return set()


def _primary_permission_for_menu(
    menu_name: str,
    menu_type: str | None,
    permission_code: str | None = None,
) -> str | None:
    permissions = sorted(_permissions_for_menu(menu_name, menu_type, permission_code))
    return permissions[0] if permissions else None


def _normalize_menu_type(raw_menu_type: str | None) -> str:
    menu_type = (raw_menu_type or "").strip().lower()
    if menu_type in {"directory", "button", "menu"}:
        return menu_type
    return "menu"


def _normalize_menu_path(raw_url: str | None) -> str | None:
    url = (raw_url or "").strip()
    if not url:
        return None
    if url in LEGACY_URL_PATH_MAP:
        return LEGACY_URL_PATH_MAP[url]
    if url.startswith(("http://", "https://", "/")):
        return url
    return f"/admin/{url}"
