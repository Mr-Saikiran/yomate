// Digital Asset Links for the Android app (android/). Android checks this file
// so the app can open chat.techswitch.in full screen, without a browser bar.
// The fingerprint is the SHA-256 of the release signing certificate. If you
// sign the app with a different key, add its fingerprint here.
export const ANDROID_PACKAGE = 'in.techswitch.yomate';
export const ANDROID_CERT_SHA256 = [
  'BB:F9:B7:37:F0:62:A8:08:43:72:A1:BC:A2:4A:4E:DB:69:CE:77:1B:93:68:F3:73:DF:67:80:DE:C1:E4:46:80',
];

export const ASSET_LINKS = [
  {
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: ANDROID_PACKAGE,
      sha256_cert_fingerprints: ANDROID_CERT_SHA256,
    },
  },
];
