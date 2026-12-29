"""Core Mailer implementation, active-mailer routing, and plugin recording."""

import contextvars
from dataclasses import dataclass
import functools
import itertools
import os
import re
import sys
import threading
import types
import weakref

DEFAULTS = {
    "sender": "no-reply@example.com",
    "transport": "dry_run",
    "currency": "EUR",
    "headers": {"X-Mailer": "mailer"},
}
_SETTING_KEYS = frozenset(DEFAULTS)

BUILT_IN = {
    "receipt": "Hello {name}, we received {total|money}. Thank you!",
    "issue": "Hello {name}, {text}",
    "copy": "To {to}: {body}",
}
FIELD = re.compile(r"\{(\w+)(?:\|(\w+))?\}")

_MISSING = object()
_REMOVED = object()
_IMPORTLIB_MODULES = frozenset({
    "importlib._bootstrap",
    "importlib._bootstrap_external",
    "zipimport",
})
_IMPORTLIB_EXEC_NAMES = frozenset({
    "exec_module",
    "_load_unlocked",
    "_exec",
    "_load_backward_compatible",
    "load_module",
})

_state_lock = threading.RLock()
_active_mailer = contextvars.ContextVar("_active_mailer", default=None)
_plugin_records = weakref.WeakKeyDictionary()
_plugin_entry_ids = itertools.count(1)
_builtin_module = None


@dataclass(frozen=True, slots=True)
class _Hook:
    order: object
    seq: int
    function: object
    plugin_entry_id: int | None


@dataclass(frozen=True, slots=True)
class _PluginEntry:
    kind: str
    key: object
    function: object
    entry_id: int


class _RunState:
    __slots__ = ("numbers", "counters")

    def __init__(self):
        self.numbers = itertools.count(1)
        self.counters = {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0}


class Message:
    """One mail: `number`, `sender`, `to`, `body` and `headers`. Handlers may change it."""

    numbers = itertools.count(1)

    def __init__(self, sender, to, body, headers, number=None):
        self.number = next(Message.numbers) if number is None else number
        self.sender = sender
        self.to = to
        self.body = body
        self.headers = headers


class OptOuts:
    """Addresses that want no mails any more. Upper and lower case make no difference."""

    def __init__(self):
        self.addresses = set()

    def add(self, address):
        self.addresses.add(address.lower())

    def clear(self):
        self.addresses.clear()

    def __contains__(self, address):
        return address.lower() in self.addresses


@functools.lru_cache(maxsize=1024)
def _parse_template(text):
    """Splits a template into literal text and `(field, filter_name)` tuples."""
    parts = []
    start = 0
    for match in FIELD.finditer(text):
        field, name = match.groups()
        parts.append(text[start : match.start()])
        parts.append((field, name))
        start = match.end()
    parts.append(text[start:])
    return tuple(parts)


def _invoke_handler(mailer, function, *args):
    token = _active_mailer.set(mailer)
    try:
        return function(*args)
    finally:
        _active_mailer.reset(token)


def _resolve_module(frame, caller):
    name = frame.f_globals.get("__name__")
    if isinstance(name, str):
        module = sys.modules.get(name)
        if isinstance(module, types.ModuleType) and module.__dict__ is frame.f_globals:
            return module
    for candidate in (caller, caller.f_back):
        if candidate is None:
            continue
        for value in candidate.f_locals.values():
            if isinstance(value, types.ModuleType) and value.__dict__ is frame.f_globals:
                return value
    return None


def _importing_module_for_frame(frame):
    if frame.f_code.co_name != "<module>":
        return None
    caller = frame.f_back
    if caller is None:
        return None
    if (
        caller.f_code.co_name == "_call_with_frames_removed"
        and caller.f_globals.get("__name__") == "importlib._bootstrap"
    ):
        caller = caller.f_back
        if caller is None:
            return None
    caller_module = caller.f_globals.get("__name__")
    caller_name = caller.f_code.co_name
    is_import = (
        caller_module in _IMPORTLIB_MODULES and caller_name in _IMPORTLIB_EXEC_NAMES
    ) or (
        caller_name == "exec_module"
        and caller.f_back is not None
        and caller.f_back.f_globals.get("__name__") in _IMPORTLIB_MODULES
    )
    if not is_import:
        spec = frame.f_globals.get("__spec__")
        if getattr(spec, "_initializing", False) is True:
            is_import = True
        elif caller_name == "exec_module":
            loader = caller.f_locals.get("self")
            is_import = loader is not None and spec is not None and getattr(spec, "loader", None) is loader
    if not is_import:
        return None
    return _resolve_module(frame, caller)


def _current_importing_module():
    frame = sys._getframe(1)
    try:
        while frame is not None:
            if frame.f_code is _invoke_handler.__code__:
                return None
            module = _importing_module_for_frame(frame)
            if module is not None:
                return module
            frame = frame.f_back
        return None
    finally:
        del frame


def _prepare_changes(changes):
    unknown = set(changes) - _SETTING_KEYS
    if unknown:
        raise TypeError(f"unknown settings: {', '.join(sorted(unknown))}")
    header_items = list(changes["headers"].items()) if "headers" in changes else None
    scalars = {key: value for key, value in changes.items() if key != "headers"}
    return scalars, header_items


def _resolve_from_chain(chain, attr, key):
    for instance in reversed(chain):
        mapping = getattr(instance, attr)
        if key in mapping:
            return mapping[key]
    return _MISSING


def _merge_headers_unlocked(chain):
    headers = {}
    for instance in chain:
        for name, value in instance._headers.items():
            if value is _REMOVED:
                headers.pop(name, None)
            else:
                headers[name] = value
    return headers


def _effective_hook_entries_unlocked(chain):
    entries = []
    seen_plugin_entries = set()
    for depth, instance in enumerate(chain):
        for hook in instance._hooks:
            if hook.plugin_entry_id is not None:
                if hook.plugin_entry_id in seen_plugin_entries:
                    continue
                seen_plugin_entries.add(hook.plugin_entry_id)
            entries.append((hook.order, depth, hook.seq, hook))
    entries.sort(key=lambda item: (item[0], item[1], item[2]))
    return [item[3] for item in entries]


def _snapshot_template_unlocked(chain, template):
    text = _resolve_from_chain(chain, "_templates", template)
    if text is _MISSING:
        raise LookupError(f"unknown template: {template}")
    parts = _parse_template(text)
    filters = {}
    for part in parts:
        if isinstance(part, tuple):
            _, filter_name = part
            if filter_name is not None and filter_name not in filters:
                convert = _resolve_from_chain(chain, "_filters", filter_name)
                if convert is _MISSING:
                    raise LookupError(f"unknown filter: {filter_name}")
                filters[filter_name] = convert
    return parts, filters


def _render_parts(mailer, parts, filters, data):
    values = data or {}
    chunks = []
    for part in parts:
        if isinstance(part, str):
            chunks.append(part)
        else:
            field, filter_name = part
            raw = values[field]
            if filter_name is None:
                chunks.append(str(raw))
            else:
                chunks.append(str(_invoke_handler(mailer, filters[filter_name], raw)))
    return "".join(chunks)


class Mailer:
    """An isolated mailer with its own settings, handlers, templates, opt-outs and outbox."""

    def __init__(self, **options):
        scalars, header_items = _prepare_changes(options)
        self._init_empty(parent=None)
        with _state_lock:
            self._settings = {
                "transport": DEFAULTS["transport"],
                "currency": DEFAULTS["currency"],
            }
            self._headers = dict(DEFAULTS["headers"])
            self._templates = dict(BUILT_IN)
            if _builtin_module is not None:
                self._used_plugins.add(_builtin_module)
                for entry in _plugin_records.get(_builtin_module, ()):
                    self._apply_entry_unlocked(entry)
            self._configure_unlocked(scalars, header_items)

    def _init_empty(self, parent):
        self._parent = parent
        self._settings = {}
        self._headers = {}
        self._templates = {}
        self._transports = {}
        self._filters = {}
        self._hooks = []
        self._hook_seq = 0
        self._opt_outs = OptOuts()
        self._used_plugins = weakref.WeakSet()
        self._run_state = _RunState()
        self.outbox = []

    def _chain(self):
        chain = []
        current = self
        while current is not None:
            chain.append(current)
            current = current._parent
        chain.reverse()
        return chain

    def _next_hook_seq(self):
        seq = self._hook_seq
        self._hook_seq += 1
        return seq

    def _configure_unlocked(self, scalars, header_items):
        if header_items is not None:
            is_child = self._parent is not None
            for name, value in header_items:
                if value is None:
                    if is_child:
                        self._headers[name] = _REMOVED
                    else:
                        self._headers.pop(name, None)
                else:
                    self._headers[name] = value
        self._settings.update(scalars)

    def _apply_entry_unlocked(self, entry):
        if entry.kind == "before_send":
            self._hooks.append(_Hook(entry.key, self._next_hook_seq(), entry.function, entry.entry_id))
        elif entry.kind == "transport":
            self._transports[entry.key] = entry.function
        elif entry.kind == "template_filter":
            self._filters[entry.key] = entry.function

    def configure(self, **changes):
        """Changes the settings that are given. Headers are added to the ones already set."""
        scalars, header_items = _prepare_changes(changes)
        with _state_lock:
            self._configure_unlocked(scalars, header_items)

    def get_settings(self):
        """A copy of the settings."""
        with _state_lock:
            chain = self._chain()
            settings = {}
            for instance in chain:
                settings.update(instance._settings)
            if "sender" not in settings:
                sender = os.environ.get("MAIL_FROM", DEFAULTS["sender"])
                chain[0]._settings["sender"] = sender
                settings["sender"] = sender
            settings["headers"] = _merge_headers_unlocked(chain)
            return settings

    def before_send(self, function=None, *, order=0):
        """Registers a function that gets each mail before it goes out.

        Use it as `@before_send` or as `@before_send(order=5)`. Low numbers run first, equal numbers
        in the order they were registered. A function that returns False stops the mail.
        """

        def register(function):
            with _state_lock:
                self._hooks.append(_Hook(order, self._next_hook_seq(), function, None))
            return function

        return register if function is None else register(function)

    def transport(self, name):
        """Registers the function that delivers mails when the setting `transport` is this name."""

        def register(function):
            with _state_lock:
                self._transports[name] = function
            return function

        return register

    def template_filter(self, name):
        """Registers a function for templates. `{total|money}` uses the filter `money`."""

        def register(function):
            with _state_lock:
                self._filters[name] = function
            return function

        return register

    def use(self, plugin):
        """Adds every handler an already-imported plugin module registered during import."""
        with _state_lock:
            chain = self._chain()
            if any(plugin in instance._used_plugins for instance in chain):
                return
            self._used_plugins.add(plugin)
            entries = _plugin_records.get(plugin)
            if not entries:
                return
            for entry in entries:
                self._apply_entry_unlocked(entry)

    def add_template(self, name, text):
        """Adds a template or replaces one, also a built-in one."""
        with _state_lock:
            self._templates[name] = text

    def render(self, template, data=None):
        """Fills in the fields. `{total|money}` passes the value through the filter `money`."""
        with _state_lock:
            parts, filters = _snapshot_template_unlocked(self._chain(), template)
        return _render_parts(self, parts, filters, data)

    def opt_out(self, address):
        """Sends nothing to this address from now on."""
        normalized = address.lower()
        with _state_lock:
            self._opt_outs.addresses.add(normalized)

    def send(self, to, template, data=None, headers=None):
        """Sends a mail and returns "sent", "opted_out" or "stopped".

        `headers` win over the headers in the settings. When the transport raises, the mail counts
        as failed, it is not in the outbox, and the caller gets the error.
        """
        to_key = to.lower()
        header_items = None if headers is None else list(headers.items())
        with _state_lock:
            chain = self._chain()
            run_state = self._run_state
            if any(to_key in instance._opt_outs.addresses for instance in chain):
                run_state.counters["opted_out"] += 1
                return "opted_out"
            parts, filters = _snapshot_template_unlocked(chain, template)
            sender = _resolve_from_chain(chain, "_settings", "sender")
            if sender is _MISSING:
                sender = os.environ.get("MAIL_FROM", DEFAULTS["sender"])
                chain[0]._settings["sender"] = sender
            merged_headers = _merge_headers_unlocked(chain)
            if header_items is not None:
                for name, value in header_items:
                    if value is None:
                        merged_headers.pop(name, None)
                    else:
                        merged_headers[name] = value
            hooks = tuple(hook.function for hook in _effective_hook_entries_unlocked(chain))
            transport_name = _resolve_from_chain(chain, "_settings", "transport")
            transport_fn = _resolve_from_chain(chain, "_transports", transport_name)

        body = _render_parts(self, parts, filters, data)
        with _state_lock:
            number = next(run_state.numbers)
        message = Message(sender, to, body, merged_headers, number=number)

        for handler in hooks:
            if _invoke_handler(self, handler, message) is False:
                with _state_lock:
                    if self._run_state is run_state:
                        run_state.counters["stopped"] += 1
                return "stopped"

        try:
            if transport_fn is _MISSING:
                raise LookupError(f"unknown transport: {transport_name}")
            _invoke_handler(self, transport_fn, message)
        except Exception:
            with _state_lock:
                if self._run_state is run_state:
                    run_state.counters["failed"] += 1
            raise

        with _state_lock:
            if self._run_state is run_state:
                self.outbox.append(message)
                run_state.counters["sent"] += 1
        return "sent"

    def stats(self):
        """How many mails were sent, opted out, stopped and failed. A copy."""
        with _state_lock:
            return dict(self._run_state.counters)

    def copy(self, **options):
        """Returns an independent copy of this mailer, then applies `options`."""
        scalars, header_items = _prepare_changes(options)
        clone = Mailer.__new__(Mailer)
        clone._init_empty(parent=None)
        with _state_lock:
            chain = self._chain()
            settings = {}
            templates = {}
            transports = {}
            filters = {}
            opt_outs = set()
            used_plugins = weakref.WeakSet()
            for instance in chain:
                settings.update(instance._settings)
                templates.update(instance._templates)
                transports.update(instance._transports)
                filters.update(instance._filters)
                opt_outs.update(instance._opt_outs.addresses)
                used_plugins.update(instance._used_plugins)
            clone._settings = settings
            clone._headers = _merge_headers_unlocked(chain)
            clone._templates = templates
            clone._transports = transports
            clone._filters = filters
            clone._opt_outs.addresses = opt_outs
            clone._used_plugins = used_plugins
            effective_hooks = _effective_hook_entries_unlocked(chain)
            clone._hooks = [
                _Hook(hook.order, seq, hook.function, hook.plugin_entry_id)
                for seq, hook in enumerate(effective_hooks)
            ]
            clone._hook_seq = len(clone._hooks)
            clone._configure_unlocked(scalars, header_items)
        return clone

    def child(self, **options):
        """Returns a linked child mailer backed by this one, then applies `options`."""
        scalars, header_items = _prepare_changes(options)
        derived = Mailer.__new__(Mailer)
        derived._init_empty(parent=self)
        with _state_lock:
            derived._configure_unlocked(scalars, header_items)
        return derived

    def _get_hooks(self):
        with _state_lock:
            return [hook.function for hook in _effective_hook_entries_unlocked(self._chain())]

    def _get_transport(self, name):
        with _state_lock:
            fn = _resolve_from_chain(self._chain(), "_transports", name)
            if fn is _MISSING:
                raise LookupError(f"unknown transport: {name}")
            return fn

    def _get_filter(self, name):
        with _state_lock:
            fn = _resolve_from_chain(self._chain(), "_filters", name)
            if fn is _MISSING:
                raise LookupError(f"unknown filter: {name}")
            return fn

    def _clear_settings(self):
        with _state_lock:
            self._settings = {
                "transport": DEFAULTS["transport"],
                "currency": DEFAULTS["currency"],
            }
            self._headers = dict(DEFAULTS["headers"])

    def _clear_templates(self):
        with _state_lock:
            self._templates = dict(BUILT_IN)

    def _reset_for_tests(self):
        with _state_lock:
            self._settings = {
                "transport": DEFAULTS["transport"],
                "currency": DEFAULTS["currency"],
            }
            self._headers = dict(DEFAULTS["headers"])
            self._templates = dict(BUILT_IN)
            self._opt_outs.clear()
            self._run_state = _RunState()
            old_messages = list(self.outbox)
            self.outbox.clear()
        del old_messages


default_mailer = Mailer()


def set_builtin_module(module):
    global _builtin_module
    with _state_lock:
        _builtin_module = module
        default_mailer._used_plugins.add(module)


def current_mailer():
    active = _active_mailer.get()
    if active is None:
        return default_mailer
    if _current_importing_module() is not None:
        return default_mailer
    return active


def register_package_handler(kind, key, function):
    plugin = _current_importing_module()
    if plugin is not None:
        with _state_lock:
            entry = _PluginEntry(kind, key, function, next(_plugin_entry_ids))
            _plugin_records.setdefault(plugin, []).append(entry)
            default_mailer._used_plugins.add(plugin)
            default_mailer._apply_entry_unlocked(entry)
        return function
    active = _active_mailer.get()
    target = default_mailer if active is None else active
    with _state_lock:
        if kind == "before_send":
            target._hooks.append(_Hook(key, target._next_hook_seq(), function, None))
        elif kind == "transport":
            target._transports[key] = function
        elif kind == "template_filter":
            target._filters[key] = function
    return function
