/** 浏览器 TTS 朗读英文（无依赖；ArkWeb/Chromium 均支持 speechSynthesis） */
export function speak(text: string) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return
  // 打断上一次朗读，避免快速连点时语音叠加
  window.speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(text)
  u.lang = 'en-US'
  u.rate = 0.9
  window.speechSynthesis.speak(u)
}
