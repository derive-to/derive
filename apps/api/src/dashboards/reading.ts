import {
  againstBefore,
  artifactHref,
  ask,
  dashboard,
  filter,
  measure,
  number,
  over,
  share,
  top,
  where,
} from "./parts"

/**
 * Who reads what the workspace publishes, and what nobody else has opened. Views are every
 * open; a reader is one person on one artifact; read through means they stayed to read it.
 */
export const READING = dashboard(
  "reading",
  "Reading",
  "First opens count each reader once per artifact. Read-through shows how many stayed to read.",
  [
    {
      height: 2,
      tiles: [
        [
          "views",
          3,
          number(
            "Views",
            ask("view", { measures: [measure("m_n", "view.count")], time: againstBefore("view") }),
          ),
        ],
        [
          "readers",
          3,
          number(
            "First opens",
            ask("visit", {
              measures: [measure("m_r", "visit.readers")],
              time: againstBefore("visit"),
            }),
          ),
        ],
        [
          "readThrough",
          3,
          number(
            "Read-through rate",
            ask("visit", {
              measures: [measure("m_part", "visit.read"), measure("m_whole", "visit.readers")],
              ...share("Read through"),
              time: againstBefore("visit"),
            }),
          ),
        ],
        [
          "unread",
          3,
          number(
            "Still unread by others",
            ask("artifact", {
              measures: [measure("m_n", "artifact.count")],
              filters: {
                id: "f",
                all: [where("u", "artifact.unread", true), where("a", "artifact.archived", false)],
              },
              time: againstBefore("artifact"),
            }),
          ),
        ],
      ],
    },
    {
      height: 4,
      tiles: [
        [
          "perDay",
          8,
          {
            kind: "area",
            title: "Views per day",
            queries: {
              main: ask("view", {
                measures: [measure("m_n", "view.count")],
                dimensions: [{ id: "from", member: "view.from" }],
                time: { ...over("view"), grain: "day" },
                fill: "zero",
              }),
            },
          },
        ],
        [
          "from",
          4,
          {
            kind: "parts",
            title: "Share of views",
            queries: {
              main: ask("view", {
                measures: [measure("m_n", "view.count")],
                dimensions: [{ id: "from", member: "view.from" }],
                time: over("view"),
              }),
            },
          },
          [
            "confirmed",
            {
              kind: "parts",
              title: "Did readers stay to read?",
              queries: {
                main: ask("visit", {
                  measures: [measure("m_r", "visit.readers")],
                  dimensions: [{ id: "read", member: "visit.readThrough" }],
                  time: over("visit"),
                }),
              },
            },
          ],
        ],
      ],
    },
    {
      height: 5,
      tiles: [
        [
          "mostRead",
          6,
          {
            kind: "list",
            title: "Most readers",
            queries: {
              main: ask("visit", {
                measures: [measure("m_r", "visit.readers")],
                dimensions: [
                  { id: "t", member: "visit.artifact.title" },
                  { id: "k", member: "visit.artifact.format" },
                  { id: "s", member: "visit.artifact.shortId" },
                ],
                time: over("visit"),
                ...top("m_r", 10),
              }),
            },
            display: {
              title: "t",
              subtitle: ["k"],
              meta: "m_r",
              href: artifactHref("s"),
              empty: "Nothing was opened in this range.",
            },
          },
        ],
        [
          "notRead",
          6,
          {
            kind: "list",
            title: "Unread by others · days since update",
            queries: {
              main: ask("artifact", {
                measures: [measure("m_d", "artifact.idle")],
                dimensions: [
                  { id: "t", member: "artifact.title" },
                  { id: "k", member: "artifact.format" },
                  { id: "s", member: "artifact.shortId" },
                ],
                filters: {
                  id: "f",
                  all: [
                    where("u", "artifact.unread", true),
                    where("a", "artifact.archived", false),
                  ],
                },
                time: over("artifact"),
                ...top("m_d", 10),
              }),
            },
            display: {
              title: "t",
              subtitle: ["k"],
              meta: "m_d",
              href: artifactHref("s"),
              empty: "No unread artifacts in this range.",
            },
          },
        ],
      ],
    },
  ],
  [filter("format", "Format", "artifact.format", "view.artifact.format", "visit.artifact.format")],
)
