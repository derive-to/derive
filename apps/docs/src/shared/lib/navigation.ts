export const documentation = {
  Workspace: "https://docs.derive.to/",
  Dashboards: "/dashboards/docs",
  Artifacts: "/derive-artifacts/docs",
} as const

// Both static builds use the same destinations. Keep same-origin links local.
export const siteLink = (site: URL | undefined, href: string) => {
  if (site?.hostname !== "docs.derive.to") return href
  if (href === documentation.Workspace) return "/"
  return href.startsWith("/") ? `https://derive.to${href}` : href
}

export const useCases = [
  [
    "Derive Workspace",
    [
      ["Sales proposals", "/use-cases#sales", "Keep quotes up to date"],
      ["Email review", "/use-cases#review", "Check claims before sending"],
      ["Engineering briefs", "/use-cases#reuse", "Reuse a technical decision"],
    ],
  ],
  [
    "Derive Dashboards",
    [
      ["Customer analytics", "/use-cases#analytics", "Embed a support dashboard"],
      ["Self-service charts", "/use-cases#builder", "Let customers build a chart"],
      ["Live reports", "/use-cases#live-reports", "Show each reader their data"],
    ],
  ],
  [
    "Derive Artifacts",
    [
      ["AI report review", "/use-cases#reports", "Comment inside your app"],
      ["Agent revisions", "/use-cases#revisions", "Keep a history of edits"],
      ["Team votes", "/use-cases#votes", "Collect one vote per reader"],
    ],
  ],
] as const

export const products = {
  Workspace: ["Derive Workspace", "/", "Share reports with your team"],
  Dashboards: ["Derive Dashboards", "/dashboards", "Embed charts and a dashboard builder"],
  Artifacts: ["Derive Artifacts", "/derive-artifacts", "Embed review, comments and votes"],
} as const

export const workspaceLinks = [
  ["Scheduled agents", "/#agents"],
  ["Shared artifacts", "/#demo"],
  ["Skills and templates", "/#conventions"],
  ["Self-host Derive", "/#self-host"],
] as const
export const developerGuides = ["Developer guides", "/learn#developers"] as const

export const menus = [
  {
    label: "Products",
    study: "skills",
    feature: ["Explore all products", "/learn"],
    sections: [
      ["For your team", [products.Workspace, ...workspaceLinks]],
      ["Embed in your product", [products.Dashboards, products.Artifacts, developerGuides]],
    ],
  },
  {
    label: "Use cases",
    study: "templates",
    feature: ["All use cases", "/use-cases"],
    sections: useCases,
  },
  {
    label: "For agents",
    study: "grid",
    feature: ["Agent quickstart", "/for-agents"],
    sections: [
      [
        "Connect",
        [
          ["Workspace MCP", "/for-agents#connect", "Set up your agent"],
          ["Dashboards MCP", "/dashboards/docs/mcp", "Query your own data"],
          ["Artifacts tools", "/derive-artifacts/docs/agents", "Publish a local revision"],
        ],
      ],
      [
        "Read as Markdown",
        [
          ["Derive Workspace index", "https://docs.derive.to/llms.txt"],
          ["Site index", "/learn/llms.txt"],
          ["Full site text", "/learn/llms-full.txt"],
          ["Derive Dashboards index", "/dashboards/docs/llms.txt"],
          ["Derive Artifacts index", "/derive-artifacts/docs/llms.txt"],
        ],
      ],
    ],
  },
  {
    label: "Docs",
    study: "print",
    feature: ["All guides", "/learn"],
    sections: [
      [
        "Documentation",
        [
          ["Derive Workspace docs", documentation.Workspace, "Review reports with your team"],
          ["Derive Dashboards docs", documentation.Dashboards, "Embed interactive charts"],
          ["Derive Artifacts docs", documentation.Artifacts, "Embed report review in your app"],
        ],
      ],
      [
        "Explore",
        [
          ["Examples", "/examples"],
          ["Blog", "/blog"],
          ["GitHub", "https://github.com/derive-to/derive"],
        ],
      ],
    ],
  },
] as const
