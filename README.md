# 影院字幕

**听几句台词，中文就跟上。**

在电影院看外语片，没有中文字幕时用的眼镜应用，跑在雷鸟 RayNeo 眼镜的 Park 平台上。进场前搜好片名；正片有人开口后，点一下「校准」。应用听几句台词，认出影片放到了哪里，中文就出现在眼镜里。

![眼镜里的画面：一行中文，下面一行英文原句](docs/glasses.png)

![手机页面：左边是首页，右边是放映页，上方的黑框和眼镜里显示的一样](docs/phone.png)

<sub>由应用代码在电脑上渲染，片名、台词和海报是自己编的。不是真机实拍。</sub>

**[下载 1.1.0 安装包](https://github.com/Dream-of-July/cinema-subs/releases/tag/v1.1.0)**，文件名 `cinema-subs-1.1.0.rpk`。没有上架雷鸟的应用商店，要[自己导入](#安装)。

> **验证到哪里了。** 0.5.1 版在影院里看完过一部英文片，显示和翻译没有大问题，译错的地方多半是字幕源自己把英文听错了，1.1.0 就是改这个。1.1.0 的搜索、比对、重译、切换语言和镜片显示在真机上试过，还没有带进影院。英文以外的影片只用自编的字幕在电脑上测过对时；日文、韩文在镜片上能不能正常显示还没试。

## 它能做什么

- **搜片名，找字幕。** 中文、英文都行，拼错一两个字母也认；拿不准是哪部时，看着海报选。也可以导入自己的 SRT、ASS、VTT，或者装着它们的 ZIP；GBK、Big5 这些老编码也认。
- **几份字幕互相校对。** 刚上映的影片，网上的字幕多是语音识别出来的，各有各的错。应用下载几份逐词比对，多数一致的用来改错；定不下来的，重译时把几种听法一起交给模型判断。转载的同一份只算一票。
- **有现成的译文，就直接用。** 原文就是中文、时间也对得上的字幕排在机翻前面。字幕库不标明是不是片方官方，应用也不会说它是。
- **影片和字幕的语言都能选。** 简体中文、繁體中文、英、日、韩、西、法、德、意、葡，识别、对时和翻译跟着换。已有的影片可以在「更多」里另译一份，原来的留着。
- **一句话分屏时好读。** 换行长短均衡，不留两三个字单占一屏；每屏按字数分时间，太短的句子会在后面的空当里多留一会儿。
- **校准一次，就不再动。** 听几句台词认出位置，再听一会儿把误差收小，然后关掉麦克风，字幕只按时间线往下走。中途进场也能对上。片头广告没有台词可对，会隔一会儿再听。
- **不准了，点「重新校准」。** 手机和眼镜上都能点。听准之前，字幕照原来的走；一直没听准，也照原来的走，手机上会说一声。
- **机翻太差，就整部重译。** 识别出逐行机翻的译文，可以用你自己的 Claude、OpenAI 或 DeepSeek 账户，通读全片后重译；一句话拆成几行时，会顺着译文的语序重新分配。译到一半可以停，下次接着译。
- **听到哪句，点哪句。** 自动对不上时，从列表里点刚听到的那句。
- **手机全黑。** 影院模式把手机屏幕变黑，字幕只在眼镜里。
- **字号、高度、行数、原句，都能调。** 差一点点，在眼镜上动一下旋钮，就能提前或推后。

它只匹配现成的字幕，不做实时翻译。

## 用之前要知道

- **认片名靠 IMDb 网站的公开联想。** 那不是正式开放的接口，哪天停了，就只能按英文片名搜，也不再有海报。文件名太乱的影片认不出来，同样没有海报。
- **不带任何影片字幕。** 搜索结果来自第三方网站 [SubtitleCat](https://www.subtitlecat.com/)，版权归原权利人，仅供个人观影参考。刚上映的影片可能搜不到，搜到的也可能不准，进场前先看一眼。
- **比对救不了大家都听错的地方。** 几份字幕错得一样，应用看不出来。
- **想几秒对上，要填自己的 OpenAI 密钥。** 用的是实时识别，费用记在你的账户上。一部影片在 6 个位置各测一次，从点按钮到对上用了 3.9–6.7 秒，误差都在 0.5 秒以内（0.1.3 版，电脑外放）。
- **不填密钥也能用，但慢。** 先试雷鸟自带的识别；用不了时改听声音的节奏，通常要 2–5 分钟。
- **校准时手机别锁屏。** 锁屏后系统会停掉麦克风。校准好以后不再用麦克风，但仍建议开着影院模式，让手机保持亮屏。
- **影片和字幕的快慢可能差一点。** 影院按每秒 24 帧放，网上的字幕多按 23.976 帧做，不管它，一小时会差出 3.6 秒。应用打开字幕时会看它按几帧做，在影院里自动走快一点；在电脑或电视上看，把「电影院」切成「家里」。看不出来的字幕按原速走，隔十几分钟再校准一次就能算出来。
- **单个文件不能超过 128 KB。** 这是平台的上限，双语字幕常常会超。压成 ZIP 再导入就行。
- 界面只有简体中文。
- 影院可能不让戴带麦克风或摄像头的眼镜，先问工作人员。应用不录像，也不保存录音。

## 隐私

没有开发者服务器，密钥、字幕和设置都只在你的手机里。以下内容会离开手机：

| 什么时候 | 发什么 | 发给谁 |
|---|---|---|
| 选了 OpenAI 识别，正在校准时 | 麦克风听到的声音；片名和字幕里的人名地名，用来认准专有名词 | OpenAI |
| 点了翻译 | 片名和原文字幕 | 你选的 Anthropic、OpenAI 或 DeepSeek |
| 搜索字幕 | 片名 | IMDb（认片名、取海报）、SubtitleCat |
| 片单里有影片还没海报 | 片名 | IMDb |

全文见[隐私政策](PRIVACY.md)（[English](PRIVACY.en.md)）。

## 安装

1. 把 `cinema-subs-1.1.0.rpk` 下载到手机。
2. 在 RayNeo AI App 的个人中心打开「开发者模式」。
3. 进「DevTool › 运行与调试 › 导入 RPK」，选这个文件。

更新也这样装。安装包用的是开发签名，不是商店签名；RayNeo AI App 以后改了开发者模式，步骤可能会变。

## 从源码构建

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

代码分三层：`src/core` 是字幕、校准和翻译的算法，不依赖眼镜；`src/app` 管状态；`src/ui` 是手机和眼镜的界面。`tools/sim` 可以拿一段自己的录音和字幕，在电脑上模拟放映。

## 反馈

到 [Issues](https://github.com/Dream-of-July/cinema-subs/issues) 说说是哪部影片、哪里没对上。「识别与翻译 › 高级」页可以截图附上，里面只有时间和错误码。请不要贴字幕全文和密钥。

## English

Subtitles in your RayNeo glasses, for foreign-language films at the cinema. The app listens to a few lines of dialogue, works out where the film is, then switches the microphone off and keeps a steady timeline until you ask it to calibrate again. It compares several versions of the subtitles to correct lines that speech recognition misheard, prefers a ready-made translation when there is one, and lets you choose the spoken and the shown language from ten. It ships with no film subtitles, needs your own OpenAI key for fast matching, and its interface is in Simplified Chinese only. To install, download `cinema-subs-1.1.0.rpk` from [Releases](https://github.com/Dream-of-July/cinema-subs/releases/tag/v1.1.0), turn on developer mode in the RayNeo AI app, and import the file in DevTool. It is not in the RayNeo store. Version 0.5.1 was used for one whole English-language film in a cinema; 1.1.0 has been tried on the phone and glasses but not in a cinema, and languages other than English have only been tested with made-up subtitles.

## 许可

代码用 [MIT 许可](LICENSE)。许可不包括你搜到或导入的字幕。
