# Feishu permissions and configuration

## Personal accounts

Check the selected account under **Access permissions**. Open a module and choose **Set permissions** beside an action. In standard modules, actions that share a Feishu permission are granted together. Enabling the entire calendar module also requests access to edit and delete events.

- If the browser stays closed, select **Open Feishu authorization page**. If authentication expires, choose **Reconnect**. For a legacy calendar connection, use the plus button below the account list and authorize the original Feishu account.
- If a document is inaccessible, open the original link in Feishu with the same account and check sharing settings. If appending text fails after creating a document, continue in the same document.
- **Turn off in KeeCo** keeps the Feishu grant. Turn the module back on to resume access. To stop using an account, select **Disconnect** from its menu.

## MCP permissions

Open **Feishu MCP** → **Manage MCP permissions** and select a personal account connected through OAuth. Confirm **Automatically use tools within Feishu permissions** to let the agent use common and catalog tools covered by this account’s current and future grants. This includes tools added later and high-risk writes. Turning this on requests no additional permissions and keeps tools you disabled turned off. Turning it off retains only tools you enabled separately and leaves Feishu permissions unchanged.

Search **Open API tools** by name, service or permission to check each tool’s risk and status.

- **Awaiting approval** — Choose **Set permissions**, check the account and missing permissions, then confirm in Feishu. With automatic access on, other tools that use these permissions also become available unless you disabled them. Contact your Feishu administrator if the app lacks the required permissions.
- **Disabled** — Re-enable the tool in KeeCo and confirm. If it also shows **Awaiting approval**, review and grant the missing permissions first.
- **Callable** — The agent can discover this tool for the current connection. Execution depends on KeeCo policies, Feishu resource access and service availability. Choose **Disable** to turn off just this tool and keep the Feishu grant.

Reading direct messages, reading group messages and sending messages require different Feishu permissions. Before a high-risk write, check the recipients, items to delete or access changes involved. If a write has no confirmed result, check Feishu before trying again.

### Catalog updates

With automatic access on, the plugin checks Feishu’s official public catalog on GitHub when you open the permissions page or when an agent discovers tools or calls a catalog tool. These anonymous checks normally run at most once an hour and send no account information to the catalog. The catalog covers the subset of Feishu APIs that the plugin can validate and call. The plugin also verifies each known remote MCP tool by name with Feishu.

The permissions page shows the catalog source and last successful sync time, if available. If an update fails, the plugin uses the last valid cached catalog or its built-in copy. It retries on the next use after five minutes.

## Enterprise messaging and directory

Install and enable Feishu for the current organization, then configure messaging and directory access separately.

1. **Messaging** — In the plugin’s **Online configuration**, enter the app ID, app secret and either a verification token or an encryption key. Enable the bot in Feishu and subscribe to the receive message event using the callback URL shown in KeeCo. For group replies, enter the bot’s Open ID and enable group mentions.
2. **Directory** — In **Enterprise Integration**, open the Feishu binding, verify the organization ID and save it. Grant the app access to the organization, departments, member names and email addresses. Preview changes in **Teams & Members** before syncing. Generate a new preview after re-enabling the plugin.
3. **Check permissions** — Reopen the saved Feishu binding. Under **Feishu permissions**, select **Check messaging permissions** or **Check directory permissions**. Review the app ID, check time and results. These checks do not send messages or sync members.

The bot responds to active members of the current organization. Enable the Feishu organization binding and configure Feishu sign-in on a KeeCo login domain with the bot’s app ID. Members should sign in with Feishu on that domain and, if prompted, verify the KeeCo account they use in the organization. Directory sync alone does not establish this link. If the webhook returns `identity_unbound`, check these settings, the membership status and any previous account link.

Send text or rich text and mention the bot directly in group chats. Inline images and videos appear as unread placeholders. Standalone attachments do not start sessions.

For **Not granted**, enable the permission for the corresponding app in Feishu. For **Unable to verify**, check the app credentials, organization binding and administrator permissions, then select **Recheck**. If sending works but messages do not arrive, verify the callback and event subscription.

## Save selected direct messages to a personal knowledge base

Apply migration `1131` on the enterprise Web host, enable `knowledge.engine=embedded` and configure the service master key, Feishu app secret and Encrypt Key. Point `im.message.receive_v1` and `card.action.trigger` to `/integrations/feishu/tenants/:tenantId/events` with your organization ID.

Send `/kb on Full personal knowledge base name` to the bot in a direct chat and confirm the card there within ten minutes. Use `#入库 text` or `/kb save text` to save marked text. Group chats, attachments and link targets are excluded. The card supports this confirmation only. Send `/kb off` to stop collection and retain existing documents.

[Back to overview](README.md)
