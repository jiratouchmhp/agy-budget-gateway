"""Sends mails and counts them."""

import contextlib
import copy
import itertools
import threading

from .current import current_mailer, default_mailer, running_handlers, set_default
from .handlers import Handlers, merge_hooks, registered_by
from .settings import Settings, lookup_chain_setting, merge_chain_headers, resolve_chain_sender
from .templates import Templates, prepare_text, run_steps


class Message:
    """One mail: `number`, `sender`, `to`, `body` and `headers`. Handlers may change it."""

    def __init__(self, number, sender, to, body, headers):
        self.number = number
        self.sender = sender
        self.to = to
        self.body = body
        self.headers = headers


class OptOuts:
    """Addresses that want no mails any more. Upper and lower case make no difference."""

    def __init__(self, addresses=None):
        self._addresses = set() if addresses is None else set(addresses)

    def add(self, address):
        self._addresses.add(address.lower())

    def __contains__(self, address):
        return address.lower() in self._addresses


def _merge_dicts(dicts):
    merged = {}
    for mapping in dicts:
        merged.update(mapping)
    return merged


def _lookup_template(chain, template):
    for node in reversed(chain):
        if template in node._templates._texts:
            return node._templates._texts[template]
    raise LookupError(f"unknown template: {template}")


def _lookup_transport(chain, name):
    for node in reversed(chain):
        fn = node._handlers.find_transport(name)
        if fn is not None:
            return fn
    return None


class Mailer:
    """One mailer with its own settings, handlers, templates and opt-outs. See docs/mailers.md.

    The methods do the same as the package-level functions with these names, plus `use`, `copy` and
    `child`.
    """

    def __init__(self, **options):
        self._parent = None
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._in_flight = {}
        self._generation = 0
        self._handlers = Handlers()
        self._used = {"mailer.builtin"}
        # The mails that were sent, oldest first.
        self.outbox = []
        self._reset_locked()
        self._apply_locked("mailer.builtin", registered_by("mailer.builtin"))
        if options:
            self.configure(**options)

    def _chain(self):
        """Returns mailers from root ancestor down to self (the global lock order)."""
        chain = []
        node = self
        while node is not None:
            chain.append(node)
            node = node._parent
        chain.reverse()
        return chain

    def _reset_locked(self):
        self._generation += 1
        self._settings = Settings()
        self._templates = Templates()
        self._opt_outs = OptOuts()
        self._numbers = itertools.count(1)
        self._counters = {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0}
        # Still the same list, because other code imported the one of the default mailer.
        self.outbox.clear()

    def start_again(self):
        """Makes the mailer like new, but keeps the handlers."""
        tid = threading.get_ident()
        with self._cond:
            while any(t != tid and count > 0 for t, count in self._in_flight.items()):
                self._cond.wait()
            self._reset_locked()

    def child(self, **options):
        """Returns a new mailer linked to this mailer as its live parent."""
        other = type(self).__new__(type(self))
        other._parent = self
        other._lock = threading.Lock()
        other._cond = threading.Condition(other._lock)
        other._in_flight = {}
        other._generation = 0
        other._settings = Settings.empty()
        other._handlers = Handlers()
        other._used = set()
        other._templates = Templates({})
        other._opt_outs = OptOuts()
        other._numbers = itertools.count(1)
        other._counters = {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0}
        other.outbox = []
        if options:
            other.configure(**options)
        return other

    def copy(self, **options):
        """Returns a new standalone mailer starting with this mailer's effective setup."""
        chain = self._chain()
        with contextlib.ExitStack() as stack:
            for node in chain:
                stack.enter_context(node._lock)
            sender = resolve_chain_sender(chain, resolve=False)
            values = {
                "transport": lookup_chain_setting(chain, "transport"),
                "currency": lookup_chain_setting(chain, "currency"),
            }
            headers = merge_chain_headers(chain)
            hooks = merge_hooks(chain, include_tags=True)
            transports = _merge_dicts(node._handlers._transports for node in chain)
            filters = _merge_dicts(node._handlers._filters for node in chain)
            used = set().union(*(node._used for node in chain))
            templates = _merge_dicts(node._templates._texts for node in chain)
            addresses = set().union(*(node._opt_outs._addresses for node in chain))
        other = type(self).__new__(type(self))
        other._parent = None
        other._lock = threading.Lock()
        other._cond = threading.Condition(other._lock)
        other._in_flight = {}
        other._generation = 0
        other._settings = Settings(sender=sender, values=values, headers=headers)
        other._handlers = Handlers(hooks, transports, filters)
        other._used = used
        other._templates = Templates(templates)
        other._opt_outs = OptOuts(addresses)
        other._numbers = itertools.count(1)
        other._counters = {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0}
        other.outbox = []
        if options:
            other.configure(**options)
        return other

    def configure(self, **changes):
        with self._lock:
            self._settings.change(**changes)

    def get_settings(self):
        chain = self._chain()
        with contextlib.ExitStack() as stack:
            for node in chain:
                stack.enter_context(node._lock)
            return {
                "sender": resolve_chain_sender(chain, resolve=True),
                "transport": lookup_chain_setting(chain, "transport"),
                "currency": lookup_chain_setting(chain, "currency"),
                "headers": merge_chain_headers(chain),
            }

    def before_send(self, function=None, *, order=0):
        def register(fn):
            with self._lock:
                return self._handlers.before_send(fn, order=order)

        return register if function is None else register(function)

    def transport(self, name):
        def register(fn):
            with self._lock:
                return self._handlers.transport(name)(fn)

        return register

    def template_filter(self, name):
        def register(fn):
            with self._lock:
                return self._handlers.template_filter(name)(fn)

        return register

    def use(self, plugin):
        """Gives this mailer every handler that an imported plugin module registered."""
        name = plugin.__name__
        entries = registered_by(name)
        chain = self._chain()
        with contextlib.ExitStack() as stack:
            for node in chain:
                stack.enter_context(node._lock)
            if any(name in node._used for node in chain):
                return
            self._used.add(name)
            self._apply_locked(name, entries)

    def _apply_locked(self, plugin_name, entries):
        for index, (method, arguments, function) in enumerate(entries):
            if method == "before_send":
                self._handlers.before_send(function, order=arguments["order"], tag=(plugin_name, index))
            else:
                getattr(self._handlers, method)(**arguments)(function)

    def add_template(self, name, text):
        with self._lock:
            self._templates.add(name, text)

    def render(self, template, data=None):
        chain = self._chain()
        with contextlib.ExitStack() as stack:
            for node in chain:
                stack.enter_context(node._lock)
            template_text = _lookup_template(chain, template)
            filters = _merge_dicts(node._handlers._filters for node in chain)
            steps = prepare_text(template_text, filters)
        with running_handlers(self):
            return run_steps(steps, data)

    def opt_out(self, address):
        with self._lock:
            self._opt_outs.add(address)

    def send(self, to, template, data=None, headers=None):
        given_headers = copy.deepcopy(dict(headers)) if headers else {}
        chain = self._chain()
        with contextlib.ExitStack() as stack:
            for node in chain:
                stack.enter_context(node._lock)
            if any(to in node._opt_outs for node in chain):
                self._counters["opted_out"] += 1
                return "opted_out"
            # Validate template and filters before reading MAIL_FROM.
            template_text = _lookup_template(chain, template)
            filters = _merge_dicts(node._handlers._filters for node in chain)
            steps = prepare_text(template_text, filters)
            sender = resolve_chain_sender(chain, resolve=True)
            all_headers = merge_chain_headers(chain, given_headers)
            transport_name = lookup_chain_setting(chain, "transport")
            transport_fn = _lookup_transport(chain, transport_name)
            hooks = merge_hooks(chain)
            generation = self._generation
            numbers = self._numbers
            tid = threading.get_ident()
            self._in_flight[tid] = self._in_flight.get(tid, 0) + 1
        try:
            return self._finish_send(to, data, sender, all_headers, transport_name, transport_fn, hooks, generation, numbers, steps)
        finally:
            with self._cond:
                self._in_flight[tid] -= 1
                self._cond.notify_all()

    def _finish_send(self, to, data, sender, all_headers, transport_name, transport_fn, hooks, generation, numbers, steps):
        with running_handlers(self):
            body = run_steps(steps, data)
        with self._lock:
            number = next(numbers)
        message = Message(number, sender, to, body, all_headers)
        with running_handlers(self):
            for handler in hooks:
                if handler(message) is False:
                    self._count_if_current("stopped", generation)
                    return "stopped"
            try:
                if transport_fn is None:
                    raise LookupError(f"unknown transport: {transport_name}")
                transport_fn(message)
            except Exception:
                self._count_if_current("failed", generation)
                raise
        with self._lock:
            if self._generation == generation:
                self.outbox.append(message)
                self._counters["sent"] += 1
        return "sent"

    def stats(self):
        with self._lock:
            return dict(self._counters)

    def _count_if_current(self, result, generation):
        with self._lock:
            if self._generation == generation:
                self._counters[result] += 1


# builtin.py registers its handlers with this mailer when the package is imported.
set_default(Mailer())
outbox = default_mailer().outbox


def opt_out(address):
    """Sends nothing to this address from now on."""
    current_mailer().opt_out(address)


def send(to, template, data=None, headers=None):
    """Sends a mail and returns "sent", "opted_out" or "stopped".

    `headers` win over the headers in the settings. When the transport raises, the mail counts as
    failed, it is not in the outbox, and the caller gets the error.
    """
    return current_mailer().send(to, template, data, headers)


def stats():
    """How many mails were sent, opted out, stopped and failed. A copy."""
    return current_mailer().stats()


def reset_for_tests():
    """Starts again. Handlers stay, because plugins register them only once, when imported."""
    default_mailer().start_again()
