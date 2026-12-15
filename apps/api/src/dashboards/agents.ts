import {
  againstBefore,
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

const runs = measure("m_n", "job.count")

/** A list of runs in one state, each a link to its run page. */
const runList = (title: string, status: string, empty: string, inRange: boolean) => ({
  kind: "list",
  title,
  queries: {
    main: ask("job", {
      measures: [runs],
      dimensions: [
        { id: "a", member: "job.agent" },
        { id: "b", member: "job.askedBy" },
        { id: "i", member: "job.id" },
        { id: "started", member: "job.createdAt" },
      ],
      filters: where("f", "job.status", status),
      ...(inRange ? { time: over("job") } : {}),
      ...top("started", 12),
    }),
  },
  display: { title: "a", subtitle: ["b"], avatar: "a", meta: "started", href: "/tasks/{i}", empty },
})

/**
 * What agents ran for the workspace, how it went, and what is waiting on a person. A run's
 * instructions never appear: tiles read the agent, its status, who asked and when.
 */
export const AGENTS = dashboard(
  "agents",
  "Agents",
  "Success rate counts finished runs. The waiting list includes runs from all dates.",
  [
    {
      height: 2,
      tiles: [
        [
          "runs",
          3,
          number("Agent runs", ask("job", { measures: [runs], time: againstBefore("job") })),
        ],
        [
          "succeeded",
          3,
          number(
            "Success rate",
            ask("job", {
              measures: [measure("m_part", "job.succeeded"), measure("m_whole", "job.finished")],
              ...share("Succeeded"),
              time: againstBefore("job"),
            }),
          ),
        ],
        [
          "waiting",
          3,
          number("Waiting now", ask("job", { measures: [measure("m_w", "job.waiting")] })),
        ],
        [
          "typical",
          3,
          number(
            "Median duration",
            ask("job", {
              measures: [measure("m_t", "job.typical")],
              calc: [
                {
                  id: "c_t",
                  formula: { ref: "m_t" },
                  format: "duration",
                  label: "Median duration",
                },
              ],
              time: againstBefore("job"),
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
          7,
          {
            kind: "bar",
            title: "Daily runs by status",
            queries: {
              main: ask("job", {
                measures: [runs],
                dimensions: [{ id: "s", member: "job.status" }],
                time: { ...over("job"), grain: "day" },
                fill: "zero",
              }),
            },
            display: {
              colors: {
                Succeeded: "var(--dd-state-good)",
                Failed: "var(--dd-state-critical)",
                "Waiting on someone": "var(--dd-state-warning)",
                Cancelled: "var(--dd-other)",
              },
            },
          },
        ],
        [
          "byAgent",
          5,
          {
            kind: "bar",
            title: "Runs by agent",
            queries: {
              main: ask("job", {
                measures: [runs],
                dimensions: [{ id: "a", member: "job.agent" }],
                time: over("job"),
                ...top("m_n", 5),
                other: true,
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
          "waitingList",
          6,
          runList(
            "Waiting for input",
            "Waiting on someone",
            "Nothing is waiting on anyone.",
            false,
          ),
        ],
        ["failed", 6, runList("Recent failures", "Failed", "No failed runs in this range.", true)],
      ],
    },
  ],
  [filter("agent", "Agent", "job.agent"), filter("asker", "Asked by", "job.askedBy")],
)
