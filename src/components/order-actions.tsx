import * as Menu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Ban, Eye, MoreHorizontal, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { cancelOrder, deleteOrder } from "@/lib/portal/api";
import type { Order } from "@/lib/portal/types";
import { ConfirmDialog, errorText } from "@/components/ui";

const SHIPPED = ["shipped", "out_for_delivery", "delivered"];

const itemClass =
  "flex cursor-pointer select-none items-center gap-2 rounded-lg px-3 py-2 text-[13px] outline-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40 data-[highlighted]:bg-bg";

/** "⋯" menu on an order card or row: open, cancel, or delete the order. */
export function OrderActions({ order, className = "" }: { order: Order; className?: string }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState<"cancel" | "delete" | null>(null);

  const refresh = () => {
    client.invalidateQueries({ queryKey: ["orders"] });
    client.invalidateQueries({ queryKey: ["order", order.id] });
    client.invalidateQueries({ queryKey: ["dashboard"] });
    client.invalidateQueries({ queryKey: ["shell"] });
  };

  const cancel = useMutation({
    mutationFn: () => cancelOrder({ data: order.id }),
    onSuccess: () => {
      toast.success(`${order.number} cancelled`);
      setConfirm(null);
      refresh();
    },
    onError: (error) => toast.error(errorText(error)),
  });

  const remove = useMutation({
    mutationFn: () => deleteOrder({ data: order.id }),
    onSuccess: () => {
      toast.success(`${order.number} deleted`);
      setConfirm(null);
      refresh();
    },
    onError: (error) => toast.error(errorText(error)),
  });

  const cancelled = order.status === "cancelled";
  const shipped = SHIPPED.includes(order.shipmentStatus);

  return (
    <>
      <Menu.Root modal={false}>
        <Menu.Trigger asChild>
          <button
            type="button"
            aria-label={`Actions for ${order.number}`}
            className={`grid size-9 place-items-center rounded-full text-muted outline-none hover:bg-bg hover:text-ink focus-visible:ring-2 focus-visible:ring-accent ${className}`}
            onClick={(event) => event.stopPropagation()}
          >
            <MoreHorizontal className="size-5" aria-hidden="true" />
          </button>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content align="end" sideOffset={6} className="z-50 min-w-44 rounded-xl border border-line bg-surface p-1 shadow-[0_12px_32px_rgba(0,0,0,0.12)]">
            <Menu.Item className={itemClass} onSelect={() => navigate({ to: "/orders/$orderId", params: { orderId: String(order.id) } })}>
              <Eye className="size-4" aria-hidden="true" /> Open order
            </Menu.Item>
            <Menu.Item className={itemClass} disabled={cancelled || shipped} onSelect={() => setConfirm("cancel")}>
              <Ban className="size-4" aria-hidden="true" /> {cancelled ? "Already cancelled" : shipped ? "Shipped — can't cancel" : "Cancel order"}
            </Menu.Item>
            <Menu.Separator className="my-1 h-px bg-line" />
            <Menu.Item className={`${itemClass} text-bad`} onSelect={() => setConfirm("delete")}>
              <Trash2 className="size-4" aria-hidden="true" /> Delete order
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
      <ConfirmDialog
        open={confirm === "cancel"}
        title={`Cancel ${order.number}?`}
        description="The order is marked cancelled, its reserved stock is released, and Zendesk is updated. It stays in the Canceled list."
        confirmLabel="Cancel order"
        pendingLabel="Cancelling"
        cancelLabel="Keep order"
        pending={cancel.isPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => cancel.mutate()}
      />
      <ConfirmDialog
        open={confirm === "delete"}
        title={`Delete ${order.number}?`}
        description="This permanently removes the order, its items and history from the portal, and its order and payment records from Zendesk. It can't be undone. Only an admin can delete."
        confirmLabel="Delete order"
        pending={remove.isPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => remove.mutate()}
      />
    </>
  );
}
