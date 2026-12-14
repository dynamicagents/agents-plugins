import type { Definition } from "@dynamicagents/agents-core";

/** The Definition a test identity hands over until a spec configures another. */
export const TEST_DEFINITION: Definition = {
  soul: "be brief",
  skills: [
    { name: "greet", files: [{ path: "SKILL.md", content: "# greet" }] }
  ],
  mcpServers: [
    {
      name: "docs",
      url: "https://docs.example.com/mcp",
      transport: "streamable-http"
    }
  ]
};
