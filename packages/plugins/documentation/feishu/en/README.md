# Feishu

Enable the plugin and open its details. Under **Connection and authorization**, select **Connect account** → **Continue to Feishu**. Verify the account and organization on the Feishu page. If you have multiple accounts, open **Manage connections** and select one under **Access permissions** before granting access.

## Authorize agent tools

Open **Feishu MCP** → **Manage MCP permissions**, check the account and confirm **Automatically use tools within Feishu permissions**. The agent can use tools covered by your current and future grants, including newly added tools and high-risk actions such as deleting data, sending information externally or changing permissions. Turning this on requests no additional Feishu permissions. Web and desktop both work without the Feishu CLI.

For example, ask “Create a section called This week in My Tasks in Feishu.” The agent looks for tools available to the connected account. If a permission is missing, search **Open API tools** for `task.sections.create` and grant the required access.

With automatic access on, the plugin checks Feishu’s public catalog on GitHub anonymously as needed. You can disable individual tools at any time. Catalog updates preserve these exclusions. Turning off automatic access leaves only the tools you enabled separately.

## Use Feishu in a conversation

Search by keyword for accessible files. Reading their contents requires separate access.

- **Documents and wikis** — Share a document link in the conversation. If you need read access, select **Authorize Docs**. Browsing a wiki also requires wiki access. Creating documents, appending paragraphs or replacing plain text requires write access.
- **Tasks** — Try “Find unfinished tasks created this week in the Release list and show their subtasks.” Reading a list and its tasks requires task list access. Reading subtasks requires task access.
- **Calendar** — On desktop, open **Manage connections**, allow read access to calendars and events, then choose the calendars to sync. Editing or deleting an event the agent has read also requires the corresponding KeeCo permission.
- **Other resources** — Browse Drive, read spreadsheets, Base records or whiteboards, and search Minutes for transcripts and action items.

Enterprise administrators can configure bot messages, card updates and directory sync. [Permissions and configuration](configuration.md)
