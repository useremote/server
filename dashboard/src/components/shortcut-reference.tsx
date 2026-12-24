import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Table } from "@cloudflare/kumo/components/table";
import { XIcon } from "@phosphor-icons/react";
import { Keys as KeyChips } from "@remote/ui/keys";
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
        <div className="flex items-start justify-between gap-4 px-8 pt-7 pb-5">
          <div className="grid gap-1.5">
            <Dialog.Title className="text-lg font-semibold">Keyboard shortcuts</Dialog.Title>
            <Dialog.Description className="text-base text-kumo-subtle">
              Press ? outside the picture to open this list.
            </Dialog.Description>
          </div>
          <Button variant="ghost" shape="square" aria-label="Close" icon={<XIcon />} onClick={() => onOpenChange(false)} />
        </div>
        <div className="grid min-h-0 flex-1 gap-6 overflow-y-auto border-t border-kumo-hairline px-8 py-5">
          <section className="grid gap-2.5" aria-labelledby="shortcuts-session">
            <h3 id="shortcuts-session" className="text-base font-semibold">In this session</h3>
            <div className="overflow-x-auto">
              <Table aria-label="Session shortcuts">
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
          </section>
        </div>
        <div className="flex justify-end border-t border-kumo-hairline px-4 py-4 sm:px-8">
          <Button variant="primary" onClick={() => onOpenChange(false)}>Done</Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
