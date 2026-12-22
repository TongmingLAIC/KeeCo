# Feishu

On iOS and Android, choose **Capability center → More tools → Feishu**. Select tasks, calendars or both for read access, then connect your account. Register a personal app if prompted, then authorize the account. Open the Feishu app and return to KeeCo after each step. Reopen the panel to resume.

This device can connect one Feishu account per local owner without an enterprise site. Credentials are encrypted with a device key. Browse assigned open tasks, open a task in Feishu or choose a calendar to see the first 100 events over seven days. Disconnect to remove local credentials before changing accounts or access. Other devices and grants in Feishu remain unchanged.

After connecting, use a tool-capable model in a local conversation in Execute mode. Ask “What’s on my Feishu calendar today?” or “Which of my Feishu tasks are still open?” Mobile chat reads only the granted data. It cannot edit events or complete tasks.

For desktop and Web, enable the plugin and select **Connect account** under **Connection and authorization**. Check your account and organization. Switch accounts in **Manage connections**. The tools, synchronization and organization settings below require a supporting desktop or Web host.

- **Mobile browser** — Continue to Feishu and choose **Open Feishu app**. If needed, use **Open Feishu authorization page**. The phone panel also offers **Feishu (web)** for a connected HTTPS enterprise site, with a separate browser sign-in.
- **Computer** — Choose **Scan with Feishu on your phone** and scan the current code in Feishu, or continue in your browser. On first use, register the app if prompted, then return to authorize your account. Use the code on the current screen.
- **Status** — Return to the original page and wait for confirmation. Check the status manually if needed. Restart an expired request. Available options depend on the authorization method.

## Authorize agent tools

Open **Feishu MCP** → **Manage MCP permissions**, check the account and confirm **Automatically use tools within Feishu permissions**. The agent can use tools covered by your current and future grants, including newly added tools and high-risk actions such as deleting data, sending information externally or changing permissions. Turning this on requests no additional Feishu permissions. Web and desktop both work without the Feishu CLI.

For example, ask “Create a section called This week in My Tasks in Feishu.” The agent looks for tools available to the connected account. If a permission is missing, search **Open API tools** for `task.sections.create` and grant the required access.

With automatic access on, the plugin checks Feishu’s public catalog on GitHub anonymously as needed. You can disable individual tools at any time. Catalog updates preserve these exclusions. Turning off automatic access leaves only the tools you enabled separately.

## Use Feishu in a conversation

Search by keyword for accessible files. Reading their contents requires separate access.

- **Documents and wikis** — Share a document link in the conversation. If you need read access, select **Authorize Docs**. Browsing a wiki also requires wiki access. Creating documents, appending paragraphs or replacing plain text requires write access.
- **Tasks** — Try “Find unfinished tasks created this week in the Release list and show their subtasks.” Reading a list and its tasks requires task list access. Reading subtasks requires task access.
- **Calendar** — On desktop, open **Manage connections**, allow read access to calendars and events, then choose the calendars to sync. Editing or deleting an event the agent has read also requires the corresponding KeeCo permission.
- **Sheets, Base and whiteboards** — Replace or append sheet values, write a same-sheet formula, create tables and fields, change records in batches or append text to an existing whiteboard.
- **Drive and email** — Upload attachments from the current message or save ordinary Drive files and email attachments to KeeCo. Each file must be nonempty and at most 20 MiB. Inline parts, oversized attachments and redirects are unsupported. Generated .txt and .md files are limited to 64 KiB each. Drafts can include up to three such attachments. Sending a draft requires a separate grant.
- **Chat attachments** — Sending as yourself requires a Feishu message media key from the same app. To send a KeeCo attachment, connect a bot-enabled Feishu app separately with upload and send permissions. Confirm the bot identity, recipient and original file name. Images can be up to 10 MiB and ordinary files up to 20 MiB. If upload succeeds without a message receipt, check the chat before trying again.
- **Moving Drive files** — You must own the item and both folders. Verification scans up to 1,600 entries in the source. If a folder move is pending, check the destination later before trying again.

## Sync linked to-dos

Attach the Feishu task link to your personal to-do. Open two-way sync in the Feishu plugin, choose the account and item and review the title, deadline and completion state before enabling each pair. Shared, cancelled, duplicate and ambiguous items are skipped. Changes to different fields merge. Conflicts pause for your decision. Check both sides after an uncertain write. Stop sync at any time.

Sync is off by default. It runs periodically while the signed-in page is visible. On the personal local host you can also allow background sync for individual pairs while the service runs, even with the window closed. Web requires a visible signed-in page.

## Follow up in a conversation

Select a bundled skill and grant the tools you need.

- **Feishu tasks and personal todos** — Import assigned tasks with their links or update linked tasks from your todo list. Specify the direction for each run. Enable **Changes to Feishu-linked to-dos** in My Kee settings for local change alerts. This option is off by default and leaves Feishu unchanged.
- **Feishu Minutes follow-up** — Give a Minutes link or meeting number to verify commitments and turn selected actions into todos. Access to search, recordings and notes depends on the app type and meeting permissions.
- **Feishu inbox review** — Review messages, mail and approvals in the selected time range and draft replies.
- **Feishu knowledge review** — Compare Feishu files with KeeCo knowledge sources and review differences before importing anything.

Enterprise administrators can configure bot messages, card updates and directory sync. [Permissions and configuration](configuration.md)
