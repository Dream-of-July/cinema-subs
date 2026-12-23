# 影院字幕

**听几句台词，中文就跟上。**

在电影院看英文片，没有中文字幕时用的眼镜应用，跑在雷鸟 RayNeo 眼镜的 Park 平台上。进场前搜好英文片名；正片有人开口后，点一下「自动对轨」。应用听几句台词，认出影片放到了哪里，中文就出现在眼镜里。

![眼镜里的画面：一行中文，下面一行英文原句](docs/glasses.png)

<sub>由应用代码在电脑上渲染，台词是自己编的。不是眼镜实拍。</sub>

> **状态：测试版。** 在 iPhone 和雷鸟眼镜上试过，声音来自电脑外放的影片。还没有在真实影院里完整放过一部。

## 它能做什么

- **搜片名，找字幕。** 自动比对几份字幕，挑时间最准的一份。也可以导入自己的 SRT、VTT。
- **听台词，对位置。** 不用从头等，中途进场也能对上。之后隔几分钟再听一小段，偏了会自己改回来。片头广告没有台词可对，会隔一会儿再听。
- **机翻太差，就整部重译。** 识别出逐行机翻的中文，可以用你自己的 Claude、OpenAI 或 DeepSeek 账户，通读全片后重译。译到一半可以停，下次接着译。
- **听到哪句，点哪句。** 自动对不上时，从列表里点刚听到的那句。
- **手机全黑。** 影院模式把手机屏幕变黑，字幕只在眼镜里。
- **字号、高度、行数、英文原句，都能调。** 差一点点，在眼镜上转旋钮就能提前或推后。

它只匹配现成的字幕，不做实时翻译。

## 用之前要知道

- **不带任何影片字幕。** 搜索结果来自第三方网站 [SubtitleCat](https://www.subtitlecat.com/)，版权归原权利人，仅供个人观影参考。刚上映的影片可能搜不到，搜到的也可能不准，进场前先看一眼。
- **想几秒对上，要填自己的 OpenAI 密钥。** 用的是实时识别，费用记在你的账户上。一部影片在 6 个位置各测一次，从点按钮到对上用了 3.9–6.7 秒，误差都在 0.5 秒以内（0.1.3 版，电脑外放）。
- **不填密钥也能用，但慢。** 先试雷鸟自带的识别；用不了时改听声音的节奏，通常要 2–5 分钟。
- **手机不能锁屏。** 锁屏后系统会停掉麦克风。
- 界面只有简体中文。
- 影院可能不让戴带麦克风或摄像头的眼镜，先问工作人员。应用不录像，也不保存录音。

## 隐私

没有开发者服务器，密钥、字幕和设置都只在你的手机里。以下内容会离开手机：

| 什么时候 | 发什么 | 发给谁 |
|---|---|---|
| 选了 OpenAI 识别，正在对轨或核对时 | 麦克风听到的声音 | OpenAI |
| 点了翻译 | 片名和英文字幕 | 你选的 Anthropic、OpenAI 或 DeepSeek |
| 搜索字幕 | 片名 | SubtitleCat |

全文见[隐私政策](PRIVACY.md)（[English](PRIVACY.en.md)）。

## 自己装

需要 Node.js 22.18 以上、装了 RayNeo AI App 的手机，以及雷鸟的开发者工具 [`@rayneo/rapp-pack`](https://www.npmjs.com/package/@rayneo/rapp-pack)。

```sh
npm ci
npx --no-install rapp pair   # 用 RayNeo AI App 扫码配对
npm run dev                  # 装到手机和眼镜上试
npm run build                # 打出安装包 build/*.rpk
```

改完代码后：

```sh
npm test
npm run check
```

代码分三层：`src/core` 是字幕、对轨和翻译的算法，不依赖眼镜；`src/app` 管状态；`src/ui` 是手机和眼镜的界面。`tools/sim` 可以拿一段自己的录音和字幕，在电脑上模拟放映。

## 反馈

到 [Issues](https://github.com/Dream-of-July/cinema-subs/issues) 说说是哪部影片、哪里没对上。「诊断记录」页可以截图附上，里面只有时间和错误码。请不要贴字幕全文和密钥。

## English

Chinese subtitles in your RayNeo glasses, for English-language films at the cinema. The app listens to a few lines of dialogue, works out where the film is, and keeps the subtitles in time. It ships with no film subtitles, needs your own OpenAI key for fast matching, and its interface is in Simplified Chinese only. This is a beta: it has not yet been through a full screening in a real cinema.

## 许可

代码用 [MIT 许可](LICENSE)。许可不包括你搜到或导入的字幕。
