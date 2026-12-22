# Benchmark recipes

## Sizes

| Kind | Realistic | 10x |
| --- | --- | --- |
| Artifact bundle | 200 KB page, 5 assets | 20 MB, 300 assets |
| Deck | 15 slides | 150 slides |
| Artifacts in a workspace | 200 | 2,000 |
| Versions of one artifact | 10 | 100 |
| Comments on one version | 20 | 200 |
| Members | 10 | 100 |

## Timing harness (Node)

```js
// .audit/perf/bench.mjs: node .audit/perf/bench.mjs > .audit/perf/results.tsv
import { performance } from "node:perf_hooks"

export const bench = async (name, size, fn, runs = 30) => {
  for (let i = 0; i < 3; i++) await fn() // warm up
  const times = []
  for (let i = 0; i < runs; i++) {
    const t = performance.now()
    await fn()
    times.push(performance.now() - t)
  }
  times.sort((a, b) => a - b)
  const at = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))]
  console.log([name, size, at(0.5).toFixed(2), at(0.95).toFixed(2), runs].join("\t"))
}
```

## Publish over HTTP

```bash
curl -s -o /dev/null -w "%{time_starttransfer} %{time_total}\n" \
  -X POST localhost:8791/v1/artifacts -H "authorization: Bearer devtok" \
  -F 'file=@.audit/perf/big.zip;type=application/zip' -F 'title=Big'
```

## Page timings in the browser

Read them from the page itself after a load, so the harness's own overhead stays out:

```js
const nav = performance.getEntriesByType("navigation")[0]
const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime
;({ ttfb: nav.responseStart, fcp, load: nav.loadEventEnd })
```

## Queries per request

Wrap the store in a counting proxy in a scratch script, or read the server's query log for one
request at a time. A count that grows with rows on a hot path is a finding with its measured cost.
