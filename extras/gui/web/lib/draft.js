// @ts-check
// 一份草稿跟着收件人走，不跟着写信框的挂载走。回执可能在切走以后才到。
/** @typedef {{ data: string, url: string }} Pic */
export function newDraft() {
  const d = {
    text: "",
    /** 这一封是信还是目标（写信框的拨档）。寄信、目标寄出成功都回到寄信。 @type {"letter" | "goal"} */
    mode: /** @type {"letter" | "goal"} */ ("letter"),
    images: /** @type {Pic[]} */ ([]),
    busy: false,
    processing: 0,
    reserved: 0,
    refresh: () => {},
    /** @param {string} text */
    setText(text) {
      d.text = text;
      d.refresh();
    },
    /** @param {"letter" | "goal"} mode */
    setMode(mode) {
      d.mode = mode;
      d.refresh();
    },
    /** @param {Pic[]} next */
    setImages(next) {
      d.images = next;
      d.refresh();
    },
    /** @param {(text: string, images: string[]) => Promise<void>} deliver */
    async send(deliver) {
      if (d.busy || d.processing || (!d.text.trim() && !d.images.length)) return;
      const { text, images } = d;
      d.busy = true;
      d.reserved = images.length; // 给失败后放回来的图留位置。
      d.text = "";
      d.images = [];
      d.refresh();
      try {
        await deliver(text, images.map((i) => i.data));
      } catch {
        // 错误已经弹过。新写的内容也保留，由用户决定要不要重寄。
        d.text = text && d.text ? `${text}\n${d.text}` : text || d.text;
        d.images = [...images, ...d.images];
      } finally {
        d.busy = false;
        d.reserved = 0;
        d.refresh();
      }
    },
  };
  return d;
}
