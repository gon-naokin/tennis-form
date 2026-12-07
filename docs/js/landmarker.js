// 骨格を読むモデル（MediaPipe Pose Landmarker）の読み込み。ライブ リプレイのページで使う。
// 動画を選んで解析するページ（app.js）は、同じ内容を自前で持っている。

const MP_VERSION = '0.10.14';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task';

/** 読み込みに失敗すると、利用者に見せる文を message に持つ Error を投げる */
export async function createLandmarker() {
  const failed = () => new Error('骨格モデルを読み込めませんでした。通信状態を確認して、もう一度試してください。');
  let vision, fileset;
  try {
    vision = await import(`${MP_BASE}/vision_bundle.mjs`);
    fileset = await vision.FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
  } catch (e) {
    console.error(e);
    throw failed();
  }
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: 'VIDEO',
    numPoses: 1,
  });
  try {
    return await vision.PoseLandmarker.createFromOptions(fileset, options('GPU'));
  } catch (gpuError) {
    console.warn('GPU で動かせないため CPU に切り替えます', gpuError);
    try {
      return await vision.PoseLandmarker.createFromOptions(fileset, options('CPU'));
    } catch (e) {
      console.error(e);
      throw failed();
    }
  }
}
