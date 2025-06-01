declare module '@modelcontextprotocol/sdk' {
  export interface MCPOperation {
    name: string;
    description: string;
    handler: (params: any) => Promise<any>;
  }

  export interface MCPContext {
    name: string;
    description: string;
    operations: MCPOperation[];
  }

  export interface MCPServerConfig {
    contexts: MCPContext[];
  }

  export class MCPServer {
    constructor(config: MCPServerConfig);
    handleRequest(request: any): Promise<any>;
  }
} 