import { describe, it, expect, vi } from "vitest";
import { compressDesktopImages } from "../src/core/desktop-images.js";

describe("desktop screenshot policy", () => {
  const image = { type: "image" as const, mimeType: "image/png", data: "YWJj" };
  it("keeps UI text, bounds dimensions and never forwards an oversized encoding", () => {
    const text = { type: "text" as const, text: "controls" };
    const resize = vi.fn(({width, height}) => ({
      getSize: () => ({width, height}), toJPEG: () => Buffer.alloc(width === 1600 ? 1100000 : 12),
    }));
    const result = compressDesktopImages({content: [text, image]}, "en-US", () => ({
      getSize: () => ({width: 3840, height: 2160}), resize,
    }));
    expect(resize).toHaveBeenCalledWith({width: 1600, height: 900});
    expect(result.content[0]).toEqual(text);
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg", data: Buffer.alloc(12).toString("base64") });
    expect(result.content[2]).toMatchObject({text: expect.stringContaining("3840")});
  });
  it("replaces invalid images with localized text and caps input before decoding", () => {
    const decode = vi.fn(() => { throw Error("invalid") });
    const result = compressDesktopImages({content:[image, {...image,data:"a".repeat(24_000_000)}]}, "zh-CN", decode);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(result.content).toEqual(Array(2).fill({type:"text",text:expect.stringContaining("省略")}));
  });
});
import { desktopCapsuleText, registerDesktopStop } from "../src/electron/desktop-capsule-policy.js";

it("reports hotkey failure and keeps the local stop action visible in both languages", () => {
  const register = vi.fn((_key: string, _stop: () => void) => false);
  const stop = vi.fn();
  const key = registerDesktopStop(register, stop);
  expect(key).toBeNull();
  expect(desktopCapsuleText("en-US", key)).toMatchObject({ stop:"Stop now", hint:expect.stringContaining("unavailable") });
  expect(desktopCapsuleText("zh-CN", key).hint).toContain("热键不可用");
  register.mockImplementationOnce(() => { throw Error("busy") }).mockReturnValueOnce(true);
  expect(registerDesktopStop(register, stop)).toBe(register.mock.calls.at(-1)?.[0]);
});
