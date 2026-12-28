import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Table } from "@cloudflare/kumo/components/table";
import { Keys as KeyChips } from "@remote/ui/keys";
import { DialogClose } from "./common";
import { builtInShortcuts } from "../lib/shortcuts";

/** A shortcut as chips, or plain text for a row that is not a key (such as "Click the picture"). */
function Keys({ children }: { children: string }) {
  return /\s/.test(children) ? <>{children}</> : <KeyChips keys={children} />;
}

/** The shortcuts the session page handles itself. */
export function ShortcutReferenceDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog size="xl" className="flex max-h-[min(672px,calc(100svh-96px))] flex-col p-0">
        <Dialog.Title className="px-5 pt-5 pr-14 pb-4 text-lg font-semibold sm:px-8 sm:pt-7">Keyboard shortcuts</Dialog.Title>
        <div className="min-h-0 flex-1 overflow-auto border-t border-kumo-hairline px-5 py-4 sm:px-8 sm:pb-8">
              <Table aria-label="Keyboard shortcuts">
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Keys</Table.Head>
                    <Table.Head>What it does</Table.Head>
                    <Table.Head>Where</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {builtInShortcuts.map(s => (
                    <Table.Row key={s.keys}>
                      <Table.Cell><Keys>{s.keys}</Keys></Table.Cell>
                      <Table.Cell>{s.does}</Table.Cell>
                      <Table.Cell>{s.where}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
        </div>
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}
