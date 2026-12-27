# CLAUDE.md

Guidance for Claude Code when working in this repo.

## Commands

```bash
# render the bundled example (Node 24+ runs TypeScript directly)
node src/cli.ts --example three-rack --theme blueprint -o out.svg
node src/cli.ts --example three-rack --theme clean    -o out.svg
node src/cli.ts --example three-rack --theme blueprint --projection iso -o out.svg  # isometric
node src/cli.ts examples/sql-traffic.net --view traffic --projection iso -o out.svg # L4 flows, isometric

npm run render:examples   # render the tracked + built-in examples (list: scripts/render-examples.mjs)
npm run typecheck         # tsc --noEmit
npm test                  # geometry checks on layouts and routes (test/)
npm run build             # esbuild bundle -> dist/
npm run build:mcp         # esbuild bundle src/mcp-server.ts -> dist/
npm run build:editor      # editor/netscript.js + editor/netscript-editor.html

node src/cli.ts mcp        # MCP server over stdio (compile_net, render_net)
```

Rendering itself is pure string SVG with no runtime dependencies. The one
exception is `src/mcp-server.ts`, which depends on `@modelcontextprotocol/sdk`
— `cli.ts` dynamically imports it only when invoked as `netscript mcp`, so the
SDK never loads on the plain render path. Node 24+ runs the `.ts` sources
directly via type-stripping; the build uses esbuild (a bundler, so `.ts`
import specifiers are fine).

## Architecture

**Pipeline:** `model → layout → router → render`

```
src/model.ts        NetModel types (Device/Link/Rack/Port/Service/Vlan/Bond/Flow) + helpers
src/examples.ts      bundled sample models (three-rack leaf-spine, homelab logical)
src/layout.ts        deterministic tiered/rack placement; assigns x/y/w/h + zones
src/router.ts         orthogonal router: ports, lanes, row heights, jumps
src/render.ts          topology, flat: positioned model + theme -> SVG
src/traffic.ts         L4 flow layer: layoutTraffic() geometry + flat renderer
src/iso.ts               isometric PROJECTION of either scene (topology or traffic)
src/views.ts            view x projection dispatcher — renderView()
src/logical.ts        VLAN/bond/port/segment projection helpers consumed by render.ts
src/labels.ts          label placement: keeps small text off cards and other text
src/tube.ts            Ethernet tube layout + Visio-style port/IP callout SVG
src/themes.ts          palette/typography tokens (clean, blueprint, *-logical, *-hybrid)
src/glyphs.ts           vendor-neutral device glyphs + per-kind colours
src/parser.ts            `.net` text DSL -> NetModel (mode-stack based block parser)
src/serialize.ts        NetModel -> `.net` text (inverse of parser.ts)
src/mcp-server.ts     MCP server (compile_net, render_net) over stdio
src/cli.ts                CLI entry (render, and `mcp` subcommand)
src/index.ts              public API
```

**The editor's default artifact is `editor/netscript-editor.html`** — the whole
engine inlined into one double-clickable page that runs from `file://`. This is
a privacy property, not a packaging convenience: a `.net` source is routinely a
client's firewall port table, and the standalone file removes the last remote
trust (code delivery) from a tool that already computes entirely in-browser.
`build-editor.mjs` FAILS the build if that page ever gains a tag which fetches
at runtime — don't weaken that check, and don't add webfonts/CDN/analytics to
`editor/index.html`. Sharing embeds the source in the URL and is gated behind a
confirm for the same reason.

**Core principle:** the model is the source of truth; renderers are pure views.
Importers and exporters (UniFi / Proxmox / SysML v2) attach at the edges as
adapters — they never leak into the core.

### Three layers, two axes

Layers in the model: **physical** (devices/ports/cabling), **logical**
(VLANs/subnets/bonds), **flow** (L4 services + traffic). All three are
first-class in the model, the `.net` DSL, and the renderers.

Rendering has two INDEPENDENT axes, dispatched by `renderView()` in
`views.ts` — keep them independent:

- `view` — WHAT: `topology` | `traffic`
- `projection` — HOW: `flat` | `iso`

**The renderer does not editorialise about the author's choice.** Both
projections render any model; there is deliberately NO fit warning, no "you
should have used flat" hint, no auto-switching. NetScript renders what it was
asked for, the way FlowScript does — guidance on which projection suits which
diagram lives in the README, where it informs a choice instead of overriding
one. If a future change wants to surface model statistics, do it the way
FlowScript's `lint` does: a separate opt-in command that reports facts and
offers no advice.

Isometric is a *projection of a scene*, not a kind of scene. Any scene reduced
to "positioned devices + polylines in flat space" can be projected, which is
why `iso.ts` consumes `layoutModel`/`buildRoutes` and `layoutTraffic` through
one shared set of primitives. If you add a new scene, add a layout that
produces that shape and it gets isometric for free. Physical-vs-logical-vs-
hybrid is a *third*, separate selector carried by the theme's `mode`.

### Traffic view notes (the part most likely to bite)

- **A `Service` is hosted, not standalone.** It lives on a `Device` the way a
  `Port` does. Do not "simplify" this into one node per service: a vendor port
  table puts a dozen listeners on one machine, and separate nodes would claim a
  dozen firewall destinations where there is one.
- **Layout ordering is load-bearing and non-obvious.** x is assigned FIRST,
  lanes are allocated against x, and only THEN is each level's vertical gap
  sized to hold its own lane bank. Sizing gaps before counting lanes lets the
  lane band overflow into the level below, which routes flows backwards through
  the card they departed from.
- **Approach corridors are reserved during placement**, as part of a
  container's slot — not computed afterwards from final positions. A container
  taking N flows needs `APPROACH_BASE + N*APPROACH_STEP` of clear space beside
  it; without the reservation those verticals spear the neighbouring card.
  The corridor is always on the LEFT, which is what keeps it independent of the
  x positions it would otherwise have to be derived from.
- **`test/traffic.test.ts` is the spec.** Only flows to the same service may
  share a line or a landing point; everything else stays apart, on the canvas,
  and out of every card. Add the failing diagram there first.
- **The gap below a level is its band.** Flows landing on that level, from the
  level below or the level itself, take a lane in it. Every other flow (skipping
  a level, or going down) goes round the cards in an outer channel, takes a
  second lane in the band it leaves through, and the canvas grows to fit. The
  bottom level needs a band too: replies land there.
- Devices with no flows and no services are left out of the traffic view
  (`TrafficLayout.devices`). A declared service that nobody reaches stays.
- Placement is derived from the flow graph (longest-path layering over inbound
  edges), NOT from `tier`. Cycles are removed by DFS back-edge detection first:
  one documented reverse ping forms a 2-cycle that a naive guard resolves by
  inverting the whole diagram.
- Service colour is keyed on `proto/port` in **declaration order**, so the
  author's first-written flow gets the lead colour. Deliberately not sorted —
  see the comment on `serviceIndex`. Past the palette length a dash pattern is
  added as a second channel; colour alone silently aliases beyond ~16 services.
- Inbound/outbound is never stored; it's read off arrow geometry, because it's
  a point of view rather than a property of a flow.
- **No line jumps in the isometric path, on purpose.** A jump is a 2D depth
  claim ("this passes over that"); an isometric scene already carries depth in
  the projection, so the two notations contradict. The correct fix for an iso
  crossing is elevation (routing at different heights), not notation. Iso reads
  well when colour alone resolves crossings — i.e. when distinct services ÷
  flows is near 1 and the scene is a star rather than a mesh. See README.
- **Direction is marked at BOTH ends, differently**: an open ring where the
  connection is opened, a solid arrowhead where it lands, plus a *lighter*
  chevron on the line. Don't collapse these to one mark — "which end initiates"
  is the whole question the view exists to answer, and a line's lean doesn't
  answer it. Terminal head size (`ARROW`) must stay heavier than the mid-line
  chevron (`ARROW_MID`); tall multi-service hosts make small heads look weak.
- **Along-line labels hug the wire.** Use `labelSegment` (path-mid, not pure
  longest run) and a small `labelAlong` offset (~4). Large standoffs make
  captions look free-floating. Halo stroke stays thin (~2.2).
- **Final approach is a right-angle stub.** `ENTRY_STUB` (~ arrow + 2×corner
  radius) is the minimum length of the last orthogonal run into a row/socket.
  Short stubs get eaten by path rounding so the head looks diagonal. Collapse
  mid-route jogs shorter than ~0.85×ENTRY_STUB. Arrow orientation uses
  `approachRef` (walk back along the polyline), not just `pts[n-2]`.
- **Don't repeat a fact the line already carries.** Iso labels state
  `use case · proto/port` along the line, so there is deliberately no port chip
  at the landing point. Flat states it on the row instead, for the same reason.
- **Ethernet tubes** (`segment` DSL, `src/tube.ts`) — Visio rules:
  1. Callout documents an **interface**. Spur root = exact point where the
     object↔ethernet drop **touches the device** (that junction *is* the
     interface) — not offset below the box, not mid-span, not at the bus.
  2. Leader from that point to a vertical **flag bar** ("|"); port + addr
     stack beside the bar — not a square-bracket "[" terminator.
  3. Tube carries the class C CIDR; callouts show **last octet only** (`.198`).
  4. Multi-segment **bus bands**: hosts(seg0) → tube0 → hosts(seg1) → tube1
     so drops never cross another tube (iot clients sit *under* the iot bus).
  5. Vertical drops from the device edge, beside (never along) its cables. Only
     when other cards fill the way does a drop step out and go round them. Hosts + edge gateways drop; core/ToR
     fabric members do not (unless the segment has no hosts).
  6. Ports already on a segment callout are **not** also L1 port chips.
- Geometry here does not show up in types OR in a glance at the SVG. When
  changing layout, verify: no card overlap, rows contained, flows terminating
  on their row/socket, and no route crossing a card it doesn't belong to.

### Router notes (the part most likely to bite)

- **`test/helpers/route-invariants.ts` is the spec.** Every cable ends on both
  its cards, crosses no card, and shares no port or line with another cable. A
  fix that breaks one of these is wrong even if it improves one picture. Add
  the failing diagram to `test/topology.test.ts` first.
- **Ports and lanes before heights.** `planLinks` needs only x; `rowCenters`
  grows a gap whose lanes don't fit; `layoutModel` then sets y. `buildRoutes`
  replans from the same x values, so don't move cards between the two calls.
- **Any device can link to any other.** Adjacent rows use one gap, links that
  skip a row get a vertical channel clear of the cards between, and same-row
  links go side to side (neighbours) or loop through a gap. Don't add a link
  class that assumes which tiers its ends are in.
- Routes run from the link's `a` end to its `b` end, as port callouts assume.
- **Lane allocation** (`allocLanes`) is greedy interval colouring. It avoids
  overlaps but does **not** minimise crossings (no node/lane reordering yet).
- **Line-jumps** are added only where a horizontal segment is crossed by a
  *foreign* vertical. Keep this sparse — jump-noise was the failure mode of the
  original prototype.
- **Every label goes through `LabelSpace` (`src/labels.ts`).** Speeds, port names,
  bond names, VLAN pills and address callouts offer candidate positions and take
  the first clear one. Don't draw a label at a fixed spot: it will be hidden in
  somebody's diagram. `test/labels.test.ts` checks this on random models.
- Bonds draw as an offset parallel pair (`offsetPts`) plus a `LAG` tag. The
  offset is sideways to the direction of travel, so the pair never swaps sides.
- A model may have no `core`/`tor`/`edge` at all, or several of each in one
  rack. `layoutModel` places every device; don't reintroduce a `find(...)` that
  picks only the first.

## Lineage

Forked in spirit from FlowScript (kilrkrow/flowscript): the render engine,
theme system, and product-harness patterns carry over; the **layout + router**
are new, because topology is a non-hierarchical multigraph, not a flow DAG.

## Behavioral guidelines

Simplicity first; surgical changes; state assumptions before non-trivial work.
Regenerate `examples/*.svg` after any layout/router change and eyeball them —
geometry bugs don't show up in types.
