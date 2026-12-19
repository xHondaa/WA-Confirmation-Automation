# InstaPay auto confirm

When an InstaPay transfer lands, an iPhone Shortcut sends the Bank AlAhly SMS to the bot.
The bot finds the order it pays for and confirms it.

## How the bot decides

1. It reads the amount, payer name, reference number, day and time from the SMS.
2. It loads open, unpaid Shopify orders from the last 72 hours paid with InstaPay that are not tagged "💸 InstaPay Paid".
3. It keeps only the orders whose total equals the amount.
4. It scores each one: +2 if the customer sent a photo on WhatsApp in the last 24 hours (the screenshot), plus 0 to 1 for how well the names match. The Arabic SMS name is compared with the English Shopify name by sound.
5. If one order clearly scores highest, it gets confirmed. If no order has the amount, no order has a screenshot or name match, or two orders tie, you get a Telegram message instead.

On confirm, the bot:
- tags the order "💸 InstaPay Paid"
- marks it paid in Shopify, only if INSTAPAY_MARK_PAID=true
- sends the customer a WhatsApp message (this only works within 24 hours of their last message, which is true when they just sent the screenshot)
- sends you a Telegram summary

Each reference number is handled once, so the same SMS can't confirm two orders.

## Railway env

- INSTAPAY_WEBHOOK_SECRET: a long random password. Required. The Shortcut sends it.
- INSTAPAY_MARK_PAID: "true" to also mark orders paid. Leave unset to only tag them.
- INSTAPAY_LOOKBACK_HOURS: optional, defaults to 72.

## iPhone Shortcut (iOS 27)

Shortcuts app, Automation, +, Message.
- Sender: the bank's SMS sender name
- Message contains: تحويل لحظي
- Run Immediately (not "Run After Confirmation")

Actions:
1. Get Contents of URL
   - URL: (the bot's Railway address)/api/instapayCredit
   - Method: POST
   - Headers: x-instapay-secret = (the same secret as on Railway)
   - Request Body: JSON, key "text" = Shortcut Input (the message)
2. Optional: Show Notification with the result.

Set up only the SMS automation, not the InstaPay app notification as well. Otherwise one payment arrives twice without a shared reference number.
