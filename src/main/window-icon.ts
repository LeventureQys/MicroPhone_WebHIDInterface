import iconPath from '../../build/icon.ico?asset';

export const windowIcon = process.platform === 'win32' ? iconPath : undefined;
