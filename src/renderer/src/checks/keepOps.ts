// Part of a batch of additions: the ops kept, without what hangs on a part that is left out.
import type { Op } from '@shared/model/ops.ts'

export function keepOps(ops: readonly Op[], keep: (index: number) => boolean): Op[] {
  const out = new Set<string>()
  // Parents come before what is inside them.
  ops.forEach((o, i) => {
    if (o.op === 'addNode' && (!keep(i) || (o.node.parentId !== null && out.has(o.node.parentId)))) out.add(o.node.id)
  })
  return ops.flatMap((o, i): Op[] => {
    if (!keep(i)) return []
    switch (o.op) {
      case 'addNode':
        return out.has(o.node.id) ? [] : [o]
      case 'addConnector':
        return out.has(o.connector.source) || out.has(o.connector.target) ? [] : [o]
      case 'setLayout':
        return out.has(o.id) ? [] : [o]
      case 'addBoundary': {
        const nodeIds = o.boundary.nodeIds.filter((id) => !out.has(id))
        return nodeIds.length === 0 && o.boundary.nodeIds.length > 0 ? [] : [{ ...o, boundary: { ...o.boundary, nodeIds } }]
      }
      case 'updateBoundary':
        return [o.patch.nodeIds === undefined ? o : { ...o, patch: { ...o.patch, nodeIds: o.patch.nodeIds.filter((id) => !out.has(id)) } }]
      default:
        return [o]
    }
  })
}
