import unittest

import mailer
import plugins.formats  # noqa: F401  brings the filter `money` with a currency
from shop.mails import send_issue, send_receipt


class MailerTests(unittest.TestCase):
    def setUp(self):
        mailer.reset_for_tests()

    def test_sends_a_receipt(self):
        mailer.configure(sender="shop@example.com")
        order = {"email": "ann@example.com", "name": "Ann", "total": 1250}
        self.assertEqual(send_receipt(order), "sent")
        message = mailer.outbox[0]
        self.assertEqual((message.number, message.sender), (1, "shop@example.com"))
        self.assertEqual(message.body, "Hello Ann, we received 12.50 EUR. Thank you!")

    def test_skips_readers_who_opted_out(self):
        mailer.opt_out("bob@example.com")
        readers = [{"email": "Bob@example.com", "name": "Bob"}, {"email": "cy@example.com", "name": "Cy"}]
        self.assertEqual(send_issue({"list": "news", "text": "all is new."}, readers), 1)
        self.assertEqual([message.to for message in mailer.outbox], ["cy@example.com"])
        self.assertEqual(mailer.stats(), {"sent": 1, "opted_out": 1, "stopped": 0, "failed": 0})

    def test_a_handler_can_change_or_stop_a_mail(self):
        @mailer.before_send
        def only_for_this_test(message):
            message.body = message.body.replace("Dee", "D.")
            return message.to != "stop@example.com"

        mailer.send("dee@example.com", "issue", {"name": "Dee", "text": "hi."})
        self.assertEqual(mailer.outbox[0].body, "Hello D., hi.")
        self.assertEqual(mailer.send("stop@example.com", "issue", {"name": "S", "text": "hi."}), "stopped")

    def test_uses_the_configured_transport(self):
        delivered = []
        mailer.transport("test")(delivered.append)
        mailer.configure(transport="test")
        mailer.send("ann@example.com", "issue", {"name": "Ann", "text": "hi."})
        self.assertEqual(delivered, mailer.outbox)
