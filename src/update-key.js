/**
 * 更新包的发布者公钥（Ed25519，SPKI PEM）。
 *
 * 私钥不进仓库、不进构建产物，只保存在发布者的
 * `%USERPROFILE%\.icolink-update-signing\update-key.pem`。
 * 换钥等于换信任根：旧版本会拒绝新签名，不能随手重新生成。
 */
export const UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAAOqQTLxwvimMwJnjmJDwLY75KfTfsTgpE9hvj0J3+tE=
-----END PUBLIC KEY-----
`;
