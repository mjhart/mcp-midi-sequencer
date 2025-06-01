import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// Create the server with a name and version
const server = new McpServer({
  name: "MidiSequencer",
  version: "1.0.0"
});

// Connect to a transport (stdio)
const transport = new StdioServerTransport();
await server.connect(transport);