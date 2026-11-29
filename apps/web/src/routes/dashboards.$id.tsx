import { createFileRoute, redirect } from "@tanstack/react-router"

// The app's dashboards moved to /dash when /dashboards became the public site's page for
// the Derive Dashboards library. A link to one dashboard copied before the move still
// opens it.
export const Route = createFileRoute("/dashboards/$id")({
  beforeLoad: (args) => {
    throw redirect({ to: "/dash/$id", params: { id: args.params.id }, replace: true })
  },
})
