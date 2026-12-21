import type { MachineDevice } from "@pier/shared/protocol";
import book from "../pixel/computers/book.svg";
import cloud from "../pixel/computers/cloud.svg";
import computer from "../pixel/computers/computer.svg";
import linux from "../pixel/computers/linux.svg";
import mini from "../pixel/computers/mini.svg";

const devices = {
  mac_mini: { label: "Mac mini", src: mini },
  macbook: { label: "MacBook", src: book },
  macbook_air: { label: "MacBook Air", src: book },
  macbook_pro: { label: "MacBook Pro", src: book },
  linux: { label: "Linux", src: linux },
  linux_cloud: { label: "Linux cloud", src: cloud },
} satisfies Record<MachineDevice, { label: string; src: string }>;

/** An old daemon or a newer category gets the generic icon. The computer's editable name is irrelevant. */
export function computerDevice(device: MachineDevice | null | undefined) {
  return device && Object.hasOwn(devices, device) ? devices[device] : { label: null, src: computer };
}
