// three@0.160 在运行时由 Vite 打包进产物；本工程未安装 @types/three（T3 不新增依赖），
// 这里给 three 一个宽松的模块声明，视图层的公开接口另有显式类型。
declare module 'three';

declare module 'three/addons/utils/BufferGeometryUtils.js';
