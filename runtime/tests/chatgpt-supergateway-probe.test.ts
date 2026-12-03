import assert from "node:assert/strict";
import test from "node:test";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

import {
  GOAL_CONTINUE_BRIDGE_TOOL,
  GOAL_CONTINUE_TOOL,
  GOAL_UI_CLAIM_TOOL,
  GOAL_UI_HTML,
  GOAL_UI_MIME,
  GOAL_UI_NAME,
  GOAL_UI_STATUS_TOOL,
  GOAL_UI_TOOL,
  GOAL_UI_URI
} from "../src/mcp/chatgpt-goal-ui.ts";
import { verifyApprovedMcpInventory } from "../src/mcp/chatgpt-supergateway-probe.ts";

const toolName = "workspace__" + GOAL_UI_TOOL;
const expectedTools = ["filesystem__read_text_file", toolName];

function fixture(
  overrides: Partial<Parameters<typeof verifyApprovedMcpInventory>[0]> = {}
): Parameters<typeof verifyApprovedMcpInventory>[0] {
  return {
    getServerCapabilities: () => ({ tools: {}, resources: {} }),
    listTools: async () => ({
      tools: [
        { name: expectedTools[0]!, inputSchema: { type: "object" } },
        {
          name: toolName,
          inputSchema: { type: "object" },
          _meta: { ui: { resourceUri: GOAL_UI_URI } }
        }
      ]
    }),
    listResources: async () => ({
      resources: [
        {
          name: GOAL_UI_NAME,
          uri: GOAL_UI_URI,
          mimeType: GOAL_UI_MIME
        }
      ]
    }),
    listResourceTemplates: async () => ({ resourceTemplates: [] }),
    readResource: async (parameters) => {
      assert.equal(parameters.uri, GOAL_UI_URI);
      return {
        contents: [
          {
            uri: GOAL_UI_URI,
            mimeType: GOAL_UI_MIME,
            text: GOAL_UI_HTML,
            _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } }
          }
        ]
      };
    },
    ...overrides
  };
}

test("installer inventory accepts exactly the approved static goal UI", async () => {
  await verifyApprovedMcpInventory(fixture(), expectedTools, toolName);
});

test("installer inventory preserves the app-only diagnostic claim metadata", async () => {
  const claimName = "workspace__" + GOAL_UI_CLAIM_TOOL;
  const baseline = fixture();
  const { tools } = await baseline.listTools();
  const claim = {
    name: claimName,
    inputSchema: { type: "object" } as const,
    _meta: { ui: { visibility: ["app"] } }
  };
  const expected = [...expectedTools, claimName];
  await verifyApprovedMcpInventory(
    fixture({ listTools: async () => ({ tools: [...tools, claim] }) }),
    expected,
    toolName
  );
  for (const ui of [{}, { visibility: ["model", "app"] }]) {
    await assert.rejects(
      verifyApprovedMcpInventory(
        fixture({
          listTools: async () => ({
            tools: [...tools, { ...claim, _meta: { ui } }]
          })
        }),
        expected,
        toolName
      ),
      /claim metadata/u
    );
  }
});

test("installer inventory preserves the model-only read-only diagnostic status contract", async () => {
  const name = "workspace__" + GOAL_UI_STATUS_TOOL;
  const { tools } = await fixture().listTools();
  const descriptor = {
    name,
    inputSchema: { type: "object" } as const,
    outputSchema: { type: "object" } as const,
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["model"] } }
  };
  const verify = (statusTool: typeof descriptor) =>
    verifyApprovedMcpInventory(
      fixture({ listTools: async () => ({ tools: [...tools, statusTool] }) }),
      [...expectedTools, name],
      toolName
    );
  await verify(descriptor);
  await assert.rejects(
    verify({ ...descriptor, _meta: { ui: { visibility: ["app"] } } }),
    /status contract/u
  );
  await assert.rejects(
    verify({ ...descriptor, annotations: { readOnlyHint: false } }),
    /status contract/u
  );
});

test("installer inventory requires the reviewed continuation widget and app-only bridge", async () => {
  const { tools } = await fixture().listTools();
  const request = {
    name: "workspace__" + GOAL_CONTINUE_TOOL,
    inputSchema: { type: "object" } as const,
    _meta: { ui: { resourceUri: GOAL_UI_URI } }
  };
  const bridge = {
    name: "workspace__" + GOAL_CONTINUE_BRIDGE_TOOL,
    inputSchema: { type: "object" } as const,
    _meta: { ui: { visibility: ["app"] } }
  };
  const verify = (toolsUnderTest: typeof tools) =>
    verifyApprovedMcpInventory(
      fixture({ listTools: async () => ({ tools: [...tools, ...toolsUnderTest] }) }),
      [...expectedTools, request.name, bridge.name],
      toolName
    );
  await verify([request, bridge]);
  await assert.rejects(
    verify([{ ...request, _meta: { ui: { resourceUri: "ui://other" } } }, bridge]),
    /goal UI tool metadata/u
  );
  await assert.rejects(
    verify([request, { ...bridge, _meta: { ui: { visibility: ["model", "app"] } } }]),
    /claim metadata/u
  );
});

test("installer inventory rejects resources on unapproved and local surfaces", async () => {
  await assert.rejects(
    verifyApprovedMcpInventory(fixture(), expectedTools),
    /Unreviewed MCP resource capability/u
  );
  await verifyApprovedMcpInventory(
    fixture({
      getServerCapabilities: () => ({ tools: {} }),
      listTools: async () => ({
        tools: [{ name: "read_text_file", inputSchema: { type: "object" } }]
      }),
      listResources: async () => assert.fail("unapproved resource listing"),
      listResourceTemplates: async () =>
        assert.fail("unapproved template listing"),
      readResource: async () => assert.fail("unapproved resource read")
    }),
    ["read_text_file"]
  );
});

test("installer inventory rejects missing or expanded resource capabilities", async () => {
  for (const capabilities of [
    { tools: {} },
    { tools: {}, resources: { subscribe: true } },
    { tools: {}, resources: { listChanged: true } },
    { tools: {}, resources: {}, prompts: {} },
    { tools: {}, resources: {}, logging: {} },
    { tools: {}, resources: {}, completions: {} }
  ] satisfies NonNullable<ReturnType<Client["getServerCapabilities"]>>[]) {
    await assert.rejects(
      verifyApprovedMcpInventory(
        fixture({ getServerCapabilities: () => capabilities }),
        expectedTools,
        toolName
      ),
      /capability/u
    );
  }
});

test("installer inventory rejects missing metadata, extra tools and duplicate tools", async () => {
  const inputSchema = { type: "object" } as const;
  const approvedTool = {
    name: toolName,
    inputSchema,
    _meta: { ui: { resourceUri: GOAL_UI_URI } }
  };
  const fileTool = { name: expectedTools[0]!, inputSchema };
  for (const tools of [
    [fileTool, { ...approvedTool, _meta: {} }],
    [
      fileTool,
      { ...approvedTool, _meta: { ui: { resourceUri: "ui://other" } } }
    ],
    [fileTool, approvedTool, fileTool],
    [fileTool, approvedTool, { name: "unapproved", inputSchema }]
  ]) {
    await assert.rejects(
      verifyApprovedMcpInventory(
        fixture({ listTools: async () => ({ tools }) }),
        expectedTools,
        toolName
      ),
      /metadata|reviewed grants/u
    );
  }
});

test("installer inventory rejects extra resources, incomplete catalogues, and templates", async () => {
  const descriptor = {
    name: GOAL_UI_NAME,
    uri: GOAL_UI_URI,
    mimeType: GOAL_UI_MIME
  };
  for (const result of [
    { resources: [] },
    { resources: [descriptor, { name: "other", uri: "ui://other" }] },
    { resources: [{ ...descriptor, mimeType: "text/plain" }] },
    { resources: [descriptor], nextCursor: "more" }
  ]) {
    await assert.rejects(
      verifyApprovedMcpInventory(
        fixture({ listResources: async () => result }),
        expectedTools,
        toolName
      ),
      /catalogue/u
    );
  }
  await assert.rejects(
    verifyApprovedMcpInventory(
      fixture({
        listResourceTemplates: async () => ({
          resourceTemplates: [
            { name: "dynamic", uriTemplate: "file:///{path}" }
          ]
        })
      }),
      expectedTools,
      toolName
    ),
    /catalogue/u
  );
});

test("installer inventory rejects modified resource content or CSP", async () => {
  const content = {
    uri: GOAL_UI_URI,
    mimeType: GOAL_UI_MIME,
    text: GOAL_UI_HTML,
    _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } }
  };
  for (const item of [
    { ...content, text: "<html>unexpected</html>" },
    { ...content, uri: "ui://other" },
    { ...content, _meta: {} },
    {
      ...content,
      _meta: {
        ui: {
          csp: { connectDomains: ["https://example.com"], resourceDomains: [] }
        }
      }
    }
  ]) {
    await assert.rejects(
      verifyApprovedMcpInventory(
        fixture({ readResource: async () => ({ contents: [item] }) }),
        expectedTools,
        toolName
      ),
      /resource content/u
    );
  }
});
