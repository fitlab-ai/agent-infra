// fs-native-extensions 1.6.0 is built for Node-API 10.
export const NODE_RUNTIME_REQUIREMENT = '22.14.0+ on 22.x or 23.6.0+ (Node-API 10)';

export function supportsRequiredNodeApi(): boolean {
  return Number(process.versions.napi ?? '0') >= 10;
}
