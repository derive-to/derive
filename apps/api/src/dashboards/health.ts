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

const live = where("live", "artifact.archived", false)

/**
 * Whether the workspace is used, kept tidy and answered: who was active, the threads still
 * open, and the artifacts nobody has organized or touched in a while. Today's state (threads,
 * collections, quiet artifacts) ignores the range; activity follows it.
 */
export const HEALTH = dashboard(
  "health",
  "Workspace health",
  "Activity counts opens, comments and versions published by people. Member totals cover the whole workspace.",
  [
    {
      height: 2,
      tiles: [
        [
          "active",
          3,
          number(
            "Active people",
            ask("activity", {
              measures: [measure("m_p", "activity.people")],
              time: againstBefore("activity"),
            }),
          ),
        ],
        [
          "actions",
          3,
          number(
            "Actions",
            ask("activity", {
              measures: [measure("m_n", "activity.count")],
              time: againstBefore("activity"),
            }),
          ),
        ],
        [
          "newArtifacts",
          3,
          number(
            "New artifacts",
            ask("artifact", {
              measures: [measure("m_n", "artifact.count")],
              time: againstBefore("artifact"),
            }),
          ),
        ],
        [
          "newThreads",
          3,
          number(
            "Threads started",
            ask("thread", {
              measures: [measure("m_n", "thread.count")],
              time: againstBefore("thread"),
            }),
          ),
        ],
      ],
    },
    {
      height: 4,
      tiles: [
        [
          "perWeek",
          8,
          {
            kind: "line",
            title: "Weekly active people",
            queries: {
              main: ask("activity", {
                measures: [measure("m_p", "activity.people")],
                time: {
                  ...over("activity"),
                  grain: "week",
                },
                fill: "zero",
              }),
            },
          },
        ],
        [
          "byKind",
          4,
          {
            kind: "parts",
            title: "New artifacts by format",
            queries: {
              main: ask("artifact", {
                measures: [measure("m_n", "artifact.count")],
                dimensions: [{ id: "k", member: "artifact.format" }],
                time: over("artifact"),
                ...top("m_n", 5),
                other: true,
              }),
            },
          },
          [
            "byAction",
            {
              kind: "parts",
              title: "Types of activity",
              queries: {
                main: ask("activity", {
                  measures: [measure("m_n", "activity.count")],
                  dimensions: [{ id: "action", member: "activity.act" }],
                  time: over("activity"),
                }),
              },
            },
          ],
        ],
      ],
    },
    {
      height: 2,
      tiles: [
        [
          "members",
          3,
          number("Members", ask("member", { measures: [measure("m_m", "member.count")] })),
        ],
        [
          "openThreads",
          3,
          number("Open threads", ask("thread", { measures: [measure("m_o", "thread.open")] })),
        ],
        [
          "loose",
          3,
          number(
            "Outside collections",
            ask("artifact", {
              measures: [
                {
                  ...measure("m_part", "artifact.count"),
                  label: "Uncollected artifacts",
                  filter: where("out", "artifact.inCollection", false),
                },
                { ...measure("m_whole", "artifact.count"), label: "Active artifacts" },
              ],
              filters: live,
              ...share("Outside collections"),
            }),
          ),
        ],
        [
          "quiet",
          3,
          number(
            "No update in 90 days",
            ask("artifact", {
              measures: [measure("m_q", "artifact.count")],
              filters: { id: "f", all: [live, where("isQuiet", "artifact.quiet", true)] },
            }),
          ),
        ],
      ],
    },
    {
      height: 5,
      tiles: [
        [
          "threads",
          6,
          {
            kind: "list",
            title: "Oldest threads · days open",
            queries: {
              main: ask("thread", {
                measures: [measure("m_d", "thread.age")],
                dimensions: [
                  { id: "e", member: "thread.excerpt" },
                  { id: "t", member: "thread.artifact.title" },
                  { id: "s", member: "thread.artifact.shortId" },
                  { id: "b", member: "thread.author" },
                  { id: "i", member: "thread.id" },
                ],
                filters: where("o", "thread.state", "open"),
                ...top("m_d", 10),
              }),
            },
            display: {
              title: "e",
              subtitle: ["t", "b"],
              avatar: "b",
              meta: "m_d",
              href: `${artifactHref("s")}?comment={i}`,
              empty: "No open threads.",
            },
          },
        ],
        [
          "quietList",
          6,
          {
            kind: "list",
            title: "Inactive artifacts · days since update",
            queries: {
              main: ask("artifact", {
                measures: [measure("m_d", "artifact.idle")],
                dimensions: [
                  { id: "t", member: "artifact.title" },
                  { id: "k", member: "artifact.format" },
                  { id: "s", member: "artifact.shortId" },
                ],
                filters: { id: "f", all: [live, where("isQuiet", "artifact.quiet", true)] },
                ...top("m_d", 10),
              }),
            },
            display: {
              title: "t",
              subtitle: ["k"],
              meta: "m_d",
              href: artifactHref("s"),
              empty: "All active artifacts have a version in the last 90 days.",
            },
          },
        ],
      ],
    },
  ],
  [
    filter(
      "format",
      "Format",
      "artifact.format",
      "activity.artifact.format",
      "thread.artifact.format",
    ),
  ],
)
