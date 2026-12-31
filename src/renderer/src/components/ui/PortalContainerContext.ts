import { createContext } from 'react';

// 浮层跟随触发区域的令牌作用域；设置页保持默认 body 容器与实色基底。
export const PortalContainerContext = createContext<HTMLElement | undefined>(undefined);
