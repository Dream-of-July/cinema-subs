import {Button, Column, KeyEvent, Row, Space, Stack, Text, UIScene, type InputEvent, type UI} from 'rapp'
import {CANVAS, ENGLISH_SIZE, englishHeight} from '../app/caption.ts'
import type {CinemaApp} from '../app/cinema.ts'

const GREEN = 0x44ff66
/** 主色的 20%，黑底上看得出焦点在哪，又不晃眼 */
const FOCUSED = 0x0e3314
let app: CinemaApp
export function bindGlasses(model: CinemaApp): void { app = model }

/** 平时只有字幕，没有可聚焦的节点，也就不会出现焦点框。动一下旋钮才叫出菜单。 */
export class GlassesScene extends UIScene {
  protected override onCreate(): void { this.setFocusWrapEnabled(true) }

  protected override onInputEvent(event: InputEvent): void {
    if (event instanceof KeyEvent) app.glassesKey(event.code, event.key)
  }

  protected override buildContent(): UI {
    const v = app.view
    return Stack({gravity: 'topStart'}, [
      Column({}, [
        Text({str: v.captionZh, align: 'center', gravity: 'bottomCenter'}).style({
          width: CANVAS.width - CANVAS.padX * 2, height: v.zhHeight, fontSize: v.fontSize, textColor: GREEN,
        }),
        v.showEnglish.get()
          ? Text({str: v.captionEn, align: 'center', gravity: 'center', maxLines: 1}).style({
            width: CANVAS.width - CANVAS.padX * 2, height: englishHeight(), fontSize: ENGLISH_SIZE, textColor: GREEN, opacity: 0.5,
          })
          : Space(0),
      ]).style({width: CANVAS.width, padding: {left: CANVAS.padX, right: CANVAS.padX, top: 0, bottom: 0}, translateY: v.captionTop}),
      v.menuOpen.get() ? NudgeMenu() : v.status.get() ? Status() : Space(0),
    ]).style({width: CANVAS.width, height: CANVAS.height, backgroundColor: 0x000000})
  }
}

function MenuButton(label: string, action: () => void): UI {
  return Button({label}).style({
    width: 118, height: 44, fontSize: 22, textColor: GREEN, backgroundColor: {normal: 0x000000, focused: FOCUSED}, borderRadius: 8,
  }).onClick(action)
}

/** 字幕没在走时说明原因，和菜单占同一个位置 */
function Status(): UI {
  return Text({str: app.view.status, align: 'center', gravity: 'center', maxLines: 1}).style({
    width: 508, height: 30, fontSize: 20, textColor: GREEN, opacity: 0.5, translateX: 16, translateY: app.view.menuTop,
  })
}

function NudgeMenu(): UI {
  return Column({align: 'center'}, [
    Text({str: app.view.menuNote, align: 'center', gravity: 'center'}).style({width: 508, height: 30, fontSize: 18, textColor: GREEN, opacity: 0.5}),
    Row({}, [
      // 焦点先落在第一个上。误按到它也没事：没听准之前字幕不会动
      app.phone.hasEn.get() ? Row({}, [MenuButton('校准', () => app.calibrateFromGlasses()), Space(12)]) : Space(0),
      MenuButton('提前', () => app.nudgeFromGlasses(200)),
      Space(12),
      MenuButton('推后', () => app.nudgeFromGlasses(-200)),
      Space(12),
      MenuButton('×', () => app.closeMenu()),
    ]),
  ]).style({width: 508, height: 84, backgroundColor: 0x000000, translateX: 16, translateY: app.view.menuTop})
}
