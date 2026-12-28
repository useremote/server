import type { ComponentProps } from "react";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Tip } from "./tip";

type Props = Omit<ComponentProps<typeof DropdownMenu.Item>, "disabled"> & { reason?: string };

/** Kumo menu items stay in the arrow-key order when disabled. Allow hover too, but never run the action. */
export function MenuAction({ reason, ...props }: Props) {
  if (!reason) return <DropdownMenu.Item {...props} />;
  return (
    <Tip content={reason} side="left">
      <DropdownMenu.Item {...props} tabIndex={-1} disabled onClick={undefined} aria-description={reason}
        className={`${props.className ?? ""} data-disabled:pointer-events-auto`} />
    </Tip>
  );
}
