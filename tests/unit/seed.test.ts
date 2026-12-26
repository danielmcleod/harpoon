import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applySeed } from '../../src/core/ingest/apply-seed.ts'
import { Draft } from '../../src/core/ai/draft.ts'
import { kindFromImage, seedRepository } from '../../src/core/ingest/seed.ts'
import { emptyModel } from '../../src/shared/model/schema.ts'

describe('repository seed', () => {
  it('reads docker-compose services, kinds and links', async () => {
    const seed = await seedRepository('tests/fixtures/shop')
    const kinds = Object.fromEntries(seed.nodes.map((n) => [n.name, n.kind]))
    expect(kinds).toMatchObject({ gateway: 'gateway', 'orders-db': 'database', cache: 'cache', kafka: 'stream', orders: 'service' })
    expect(seed.links).toContainEqual(expect.objectContaining({ from: 'orders', to: 'payments', protocol: 'HTTP' }))
    expect(kindFromImage('bitnami/rabbitmq:3').kind).toBe('queue')
  })

  it('stages the seed into a draft with layout and evidence', async () => {
    const seed = await seedRepository('tests/fixtures/shop')
    const draft = new Draft(emptyModel({ id: 'p', name: 'P' }))
    const r = applySeed(draft, seed, 'run1')
    expect(r.added).toBe(7)
    const m = draft.model
    expect(Object.keys(m.layout)).toHaveLength(7)
    expect(m.nodes['orders']?.evidence[0]?.path).toBe('docker-compose.yml')
    expect(new Set(Object.values(m.layout).map((c) => `${c.q},${c.r}`)).size).toBe(7)
  })

  it('gets past files it cannot read as plain YAML, and names that share an id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hp-seed-'))
    try {
      await mkdir(join(root, 'charts', 'templates'), { recursive: true })
      await mkdir(join(root, 'k8s'))
      await mkdir(join(root, 'empty'))
      await writeFile(join(root, 'docker-compose.yml'), 'services:\n  redis:\n  order_service:\n    image: acme/orders\n')
      await writeFile(join(root, 'empty', 'compose.yaml'), 'services:\n')
      await writeFile(join(root, 'charts', 'templates', 'web.yaml'), 'kind: Deployment\nmetadata:\n  name: {{ include "web.name" . }}\n')
      await writeFile(join(root, 'k8s', 'orders.yaml'), 'kind: Deployment\nmetadata:\n  name: order-service\n')
      const seed = await seedRepository(root)
      expect(seed.nodes.map((n) => n.key).sort()).toEqual(['order-service', 'order_service', 'redis'])
      const draft = new Draft(emptyModel({ id: 'p', name: 'P' }))
      expect(applySeed(draft, seed, 'run1').added).toBe(3)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
