// Left panel: the architecture tree over the palette.
import { useCanEditDiagram } from '../state/editable.ts'
import { ArchitectureTree } from './ArchitectureTree.tsx'
import { Palette } from './Palette.tsx'

export function LeftPanel(): React.JSX.Element {
  const editable = useCanEditDiagram()
  return (
    <aside className="flex w-72 shrink-0 flex-col border-r bg-panel">
      <ArchitectureTree />
      {editable && <Palette />}
    </aside>
  )
}
