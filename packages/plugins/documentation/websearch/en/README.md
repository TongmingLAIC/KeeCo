# Web search

Searches with the platform's configured provider and reads pages, retaining sources and failures. Search snippets are not full-page reads. Private addresses and redirects remain restricted by the network safety rules.

## Configuration

The platform startup setting websearch.defaultProvider chooses the search provider, duckduckgo or bing; neither needs a key. Each user may make 30 requests a minute and each enterprise 300. Keywords, URLs and result scope are task inputs. No service keys in conversations.

[Configuration scope and validation](configuration.md)

## Availability and troubleshooting

Loading reflects the actual Cordis runtime. Catalog visibility alone does not grant execution permission; check conversation availability, dependencies, configuration and resource grants. Inspect actual receipts when a task fails. Refreshing a catalog cannot turn a failed task into a successful one.
