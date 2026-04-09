# Stacks MCP Wrapper

This is a wrapper around various Stacks HTTP APIs, using Cloudflare's Codemode library to provide a light MCP server interface to them.

Key files:

- `./src/specs.ts`: OpenAPI servers that are "merged" into one
- `./src/index.ts`: Cloudflare worker spec for merging multiple OpenAPI servers into one MCP server, using Codemode.
