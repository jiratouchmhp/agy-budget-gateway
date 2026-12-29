"""Functions that plugins and services register."""

import sys
import threading

from .current import current_mailer, default_mailer

_INTERNAL = frozenset(
    {
        "mailer",
        "mailer.current",
        "mailer.handlers",
        "mailer.sending",
        "mailer.settings",
        "mailer.templates",
    }
)

# What each module registered while being imported: method, arguments and function. A module is
# imported only once, so this is how `Mailer.use` finds the handlers of a plugin.
_registry_lock = threading.Lock()
_registered = {}


class Handlers:
    """The handlers of one mailer."""

    def __init__(self, hooks=None, transports=None, filters=None):
        # Triples of (order, function, tag). `tag` is `(plugin_name, index)` for hooks added via
        # `use(plugin)`, so child mailers can collapse duplicate plugin hooks while keeping direct
        # registrations separate and letting the same function have different orders per mailer.
        self._hooks = [] if hooks is None else list(hooks)
        self._transports = {} if transports is None else dict(transports)
        self._filters = {} if filters is None else dict(filters)

    def before_send(self, function=None, *, order=0, tag=None):
        def register(function):
            self._hooks.append((order, function, tag))
            return function

        return register if function is None else register(function)

    def transport(self, name):
        def register(function):
            self._transports[name] = function
            return function

        return register

    def template_filter(self, name):
        def register(function):
            self._filters[name] = function
            return function

        return register

    def get_hooks(self):
        """The `before_send` functions of this moment, in the order they run."""
        return [function for _, function, _ in sorted(self._hooks, key=lambda hook: hook[0])]

    def find_transport(self, name):
        return self._transports.get(name)

    def get_transport(self, name):
        if name not in self._transports:
            raise LookupError(f"unknown transport: {name}")
        return self._transports[name]

    def get_filter(self, name):
        if name not in self._filters:
            raise LookupError(f"unknown filter: {name}")
        return self._filters[name]


def merge_hooks(chain, *, include_tags=False):
    """Merges hooks from root to leaf, collapsing duplicate plugin hooks to the ancestor's slot."""
    seen = set()
    entries = []
    for node in chain:
        for order, fn, tag in node._handlers._hooks:
            if tag is not None:
                if tag in seen:
                    continue
                seen.add(tag)
            entries.append((order, fn, tag))
    if include_tags:
        return entries
    return [fn for _, fn, _ in sorted(entries, key=lambda hook: hook[0])]


def before_send(function=None, *, order=0):
    """Registers a function that gets each mail before it goes out.

    Use it as `@before_send` or as `@before_send(order=5)`. Low numbers run first, equal numbers in
    the order they were registered. A function that returns False stops the mail.
    """
    register = _registering("before_send", {"order": order})
    return register if function is None else register(function)


def transport(name):
    """Registers the function that delivers mails when the setting `transport` is this name."""
    return _registering("transport", {"name": name})


def template_filter(name):
    """Registers a function for templates. `{total|money}` uses the filter `money`."""
    return _registering("template_filter", {"name": name})


def registered_by(module):
    """What a module registered while being imported, in the same order."""
    with _registry_lock:
        return list(_registered.get(module, []))


def _registering(method, arguments):
    def register(function):
        module = getattr(function, "__module__", None) if _importing_module() is not None else None
        if module is not None:
            with _registry_lock:
                _registered.setdefault(module, []).append((method, arguments, function))
            target = default_mailer()
        else:
            target = current_mailer()
        return getattr(target, method)(**arguments)(function)

    return register


def _is_importlib(frame):
    if frame is None:
        return False
    name = frame.f_globals.get("__name__", "")
    return name == "importlib" or name.startswith("importlib.")


def _importing_module():
    """Returns the nearest module currently being imported, or None outside an import."""
    # `function.__module__` would miss functions like `str.title`, and taking only the direct caller
    # would miss helpers in another module while ignoring whether an import is actually in progress.
    frame = sys._getframe(1)
    try:
        while frame is not None and frame.f_globals.get("__name__") in _INTERNAL:
            frame = frame.f_back
        while frame is not None:
            name = frame.f_globals.get("__name__")
            if name in _INTERNAL or _is_importlib(frame):
                return None
            if frame.f_code.co_name == "<module>":
                spec = frame.f_globals.get("__spec__")
                if getattr(spec, "_initializing", False) or _is_importlib(frame.f_back):
                    return name
                return None
            frame = frame.f_back
        return None
    finally:
        del frame
