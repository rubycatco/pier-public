import { expect, it } from "vitest";
import { computerDevice } from "./computerDevice.ts";

it("uses one notebook icon with the reported family and a separate icon for cloud Linux", () => {
  expect(computerDevice("mac_mini").label).toBe("Mac mini");
  expect(computerDevice("macbook_pro")).toEqual({ label: "MacBook Pro", src: computerDevice("macbook_air").src });
  expect(computerDevice("linux").label).toBe("Linux");
  expect(computerDevice("linux_cloud").label).toBe("Linux cloud");
  const devices = ["mac_mini", "macbook", "linux_cloud", "linux", null] as const;
  expect(new Set(devices.map((device) => computerDevice(device).src)).size).toBe(5);
});

it("uses the same unlabeled icon for an older daemon and an unrecognized category", () => {
  expect(computerDevice(undefined)).toEqual(computerDevice(null));
  expect(computerDevice(undefined).label).toBeNull();
  expect(computerDevice(JSON.parse('"future"'))).toEqual(computerDevice(null));
});
