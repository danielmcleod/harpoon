// Code checks: the diagram against the code, git and real traffic, without AI. What a branch touches, links to code
// that went stale, what infrastructure and API files describe, and what traces show.
import { Dialog } from 'radix-ui'
import { X } from 'lucide-react'
import { Button } from '../components/ui/Button.tsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/Tabs.tsx'
import { useCanEditDiagram } from '../state/editable.ts'
import { setUi, useStore } from '../state/store.ts'
import { ChangesTab } from './ChangesTab.tsx'
import { EvidenceTab } from './EvidenceTab.tsx'
import { CHECK_TABS } from './openChecks.ts'
import type { CheckTab } from './openChecks.ts'
import { ScanTab } from './ScanTab.tsx'
import { TrafficTab } from './TrafficTab.tsx'

const LABEL: Record<CheckTab, string> = { changes: 'Branch impact', evidence: 'Links to code', scan: 'Scan files', traffic: 'Real traffic' }

export function ChecksDialog(): React.JSX.Element | null {
  const tab = useStore((s) => s.ui.checks)
  const readOnly = !useCanEditDiagram()
  if (tab === null) return null
  return (
    <Dialog.Root open onOpenChange={(o) => !o && setUi({ checks: null })}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Content className="fixed top-1/2 left-1/2 z-50 flex h-[min(720px,90vh)] w-[min(860px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border bg-popover shadow-2xl outline-none">
          <div className="flex items-center gap-2 border-b px-4 py-3">
            <Dialog.Title className="flex-1 text-sm font-semibold">Code checks</Dialog.Title>
            <Dialog.Description className="sr-only">Compare the diagram with the code, git and real traffic. No AI is used.</Dialog.Description>
            <Dialog.Close asChild>
              <Button variant="ghost" size="icon" aria-label="Close code checks">
                <X />
              </Button>
            </Dialog.Close>
          </div>
          <Tabs value={tab} onValueChange={(t) => setUi({ checks: t as CheckTab })} className="min-h-0 flex-1 px-4 pb-4">
            <TabsList>
              {CHECK_TABS.map((t) => (
                <TabsTrigger key={t} value={t}>
                  {LABEL[t]}
                </TabsTrigger>
              ))}
            </TabsList>
            <div className="min-h-0 flex-1 overflow-y-auto pt-2">
              {readOnly && tab !== 'changes' && <p className="mb-2 text-xs text-muted-foreground">Read-only here. To change the diagram from these checks, switch to Editor and show the diagram as it is today.</p>}
              <TabsContent value="changes">
                <ChangesTab />
              </TabsContent>
              <TabsContent value="evidence">
                <EvidenceTab readOnly={readOnly} />
              </TabsContent>
              <TabsContent value="scan">
                <ScanTab readOnly={readOnly} />
              </TabsContent>
              <TabsContent value="traffic">
                <TrafficTab readOnly={readOnly} />
              </TabsContent>
            </div>
          </Tabs>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
