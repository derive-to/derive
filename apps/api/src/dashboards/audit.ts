import { againstBefore, ask, dashboard, measure, number, over, top, where } from "./parts"

const events = measure("m_n", "audit.count")
const count = (title: string, category?: string) =>
  number(
    title,
    ask("audit", {
      measures: [events],
      time: againstBefore("audit"),
      ...(category ? { filters: where("area", "audit.category", category) } : {}),
    }),
  )

export const AUDIT = dashboard(
  "audit",
  "Workspace audit",
  "Who changed workspace access and settings, and what moderators did.",
  [
    {
      height: 2,
      tiles: [
        ["events", 3, count("All events")],
        ["access", 3, count("Access changes", "Access")],
        ["workspace", 3, count("Workspace changes", "Workspace")],
        ["moderation", 3, count("Moderation events", "Moderation")],
      ],
    },
    {
      height: 4,
      tiles: [
        [
          "timeline",
          8,
          {
            kind: "bar",
            title: "Events per day",
            queries: {
              main: ask("audit", {
                measures: [events],
                dimensions: [{ id: "area", member: "audit.category" }],
                time: { ...over("audit"), grain: "day" },
                fill: "zero",
              }),
            },
            display: {
              colors: {
                Access: "var(--dd-series-1)",
                Workspace: "var(--dd-series-2)",
                Moderation: "var(--dd-series-3)",
              },
            },
          },
        ],
        [
          "actions",
          4,
          {
            kind: "bar",
            title: "Most frequent actions",
            queries: {
              main: ask("audit", {
                measures: [events],
                dimensions: [{ id: "action", member: "audit.action" }],
                time: over("audit"),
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
          "actors",
          4,
          {
            kind: "bar",
            title: "Events by actor",
            queries: {
              main: ask("audit", {
                measures: [events],
                dimensions: [{ id: "actor", member: "audit.actor" }],
                time: over("audit"),
                ...top("m_n", 6),
                other: true,
              }),
            },
          },
        ],
        [
          "recent",
          8,
          {
            kind: "list",
            title: "Latest events",
            queries: {
              main: ask("audit", {
                measures: [events],
                dimensions: [
                  { id: "event", member: "audit.id" },
                  { id: "action", member: "audit.action" },
                  { id: "who", member: "audit.actor" },
                  { id: "detail", member: "audit.detail" },
                  { id: "when", member: "audit.createdAt" },
                ],
                time: over("audit"),
                order: [
                  { id: "time", by: "when", dir: "desc" },
                  { id: "tie", by: "event", dir: "desc" },
                ],
                limit: 6,
              }),
            },
            display: {
              title: "action",
              subtitle: ["who", "detail"],
              avatar: "who",
              meta: "when",
              href: "/settings/audit?id={event}",
              empty: "No events in this range.",
            },
          },
        ],
      ],
    },
  ],
)
