from .errors import BadRequest, NotFound
from .export import export_csv
from .search import search_tickets
from .views import run_view, save_view


def _dispatch(db, user, action, params):
    if action == "search":
        return {"tickets": search_tickets(db, user, params)}
    if action == "save_view":
        shared = params.get("shared", False)
        return {"view_id": save_view(db, user, params["name"], params["filters"], shared)}
    if action == "run_view":
        return {"tickets": run_view(db, user, params["view_id"])}
    if action == "export":
        return {"csv": export_csv(db, user, params)}
    raise NotFound()


def handle(db, user, action, params):
    """Runs one action. The answer always has a `status`."""
    try:
        return {"status": 200, **_dispatch(db, user, action, params)}
    except BadRequest as error:
        return {"status": 400, "error": str(error)}
    except NotFound:
        return {"status": 404, "error": "not found"}
    except Exception:
        # The reason can hold SQL or data, so it stays here.
        return {"status": 500, "error": "internal error"}
