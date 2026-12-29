from .errors import BadRequest, Forbidden, NotFound
from .export import export_report
from .query import preview_report, summary_report
from .reports import list_reports, run_report, save_report

_KNOWN_ACTIONS = frozenset(
    {"preview", "summary", "export", "save_report", "list_reports", "run_report"}
)


def _dispatch(db, user, action, params):
    if action not in _KNOWN_ACTIONS:
        raise NotFound()
    if not isinstance(params, dict):
        raise BadRequest("bad params")
    if action == "preview":
        return preview_report(db, user, params)
    if action == "summary":
        return summary_report(db, user, params)
    if action == "export":
        return export_report(db, user, params)
    if action == "save_report":
        return {"report_id": save_report(db, user, params)}
    if action == "list_reports":
        return {"reports": list_reports(db, user)}
    if action == "run_report":
        return run_report(db, user, params.get("report_id"), params.get("overrides"))
    raise NotFound()


def handle(db, user, action, params):
    """Runs one report action. Always returns a dictionary containing `status`."""
    try:
        return {"status": 200, **_dispatch(db, user, action, params)}
    except BadRequest as error:
        return {"status": 400, "error": str(error)}
    except Forbidden:
        return {"status": 403, "error": "forbidden"}
    except NotFound:
        return {"status": 404, "error": "not found"}
    except Exception:
        return {"status": 500, "error": "internal error"}
