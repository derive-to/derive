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

const versions = measure("m_n", "version.count")

/**
 * Each tile reads published versions. A new artifact is its first version.
 */
export const PUBLISHING = dashboard(
  "publishing",
  "Publishing",
  "Track new artifacts, revisions and the people and agents behind them.",
  [
    {
      height: 2,
      tiles: [
        [
          "versions",
          3,
          number(
            "Versions published",
            ask("version", { measures: [versions], time: againstBefore("version") }),
          ),
        ],
        [
          "newArtifacts",
          3,
          number(
            "New artifacts",
            ask("version", {
              measures: [{ ...versions, filter: where("first", "version.number", 1) }],
              time: againstBefore("version"),
            }),
          ),
        ],
        [
          "publishers",
          3,
          number(
            "Publishers",
            ask("version", {
              measures: [measure("m_p", "version.publishers")],
              time: againstBefore("version"),
            }),
          ),
        ],
        [
          "byAgents",
          3,
          number(
            "Agent share",
            ask("version", {
              measures: [
                {
                  ...measure("m_part", "version.count"),
                  label: "Agent versions",
                  filter: where("agents", "version.madeBy", "Agents"),
                },
                { ...measure("m_whole", "version.count"), label: "All versions" },
              ],
              ...share("Share by agents"),
              time: againstBefore("version"),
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
            kind: "bar",
            title: "Versions per day",
            queries: {
              main: ask("version", {
                measures: [versions],
                dimensions: [{ id: "who", member: "version.madeBy" }],
                time: { ...over("version"), grain: "day" },
                fill: "zero",
              }),
            },
            display: { colors: { People: "var(--dd-series-1)", Agents: "var(--dd-series-2)" } },
          },
        ],
        [
          "bySource",
          4,
          {
            kind: "bar",
            title: "Publishing sources",
            queries: {
              main: ask("version", {
                measures: [versions],
                dimensions: [{ id: "s", member: "version.source" }],
                time: over("version"),
                ...top("m_n", 5),
              }),
            },
          },
        ],
      ],
    },
    {
      height: 5,
      tiles: [
        [
          "byPerson",
          5,
          {
            kind: "bar",
            title: "Versions by publisher",
            queries: {
              main: ask("version", {
                measures: [versions],
                dimensions: [{ id: "who", member: "version.author" }],
                time: over("version"),
                ...top("m_n", 6),
                other: true,
              }),
            },
          },
        ],
        [
          "mostRevised",
          7,
          {
            kind: "list",
            title: "Artifacts with the most versions",
            queries: {
              main: ask("version", {
                measures: [versions],
                dimensions: [
                  { id: "t", member: "version.artifact.title" },
                  { id: "k", member: "version.artifact.format" },
                  { id: "s", member: "version.artifact.shortId" },
                ],
                time: over("version"),
                ...top("m_n", 6),
              }),
            },
            display: {
              title: "t",
              subtitle: ["k"],
              meta: "m_n",
              href: artifactHref("s"),
              empty: "Nothing published in this range.",
            },
          },
        ],
      ],
    },
  ],
  [
    filter("publisher", "Publisher", "version.author"),
    filter("source", "Source", "version.source"),
  ],
)
