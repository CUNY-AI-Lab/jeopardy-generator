import { useRouter } from 'next/router';
import type { MouseEventHandler } from 'react';

type HeaderProps = {
  authenticated?: boolean;
  loginNext?: string;
  onHome?: MouseEventHandler<HTMLAnchorElement>;
  onAccount?: MouseEventHandler<HTMLAnchorElement>;
};

export default function ArcadeHeader({ authenticated, loginNext, onHome, onAccount }: HeaderProps) {
  const { basePath } = useRouter();
  const loginHref = loginNext ? '/auth/start?next=' + encodeURIComponent(loginNext) : '/auth/start?next=/';

  return (
    <nav data-arcade-header aria-label="Inference Arcade">
      <a data-arcade-home aria-label="CUNY AI Lab Games home" href="https://games.ailab-452.workers.dev/" onClick={onHome}>
        <img src={basePath + '/cail-logo-white.png'} alt="CUNY AI Lab" width="1154" height="259" />
        <span>Games</span>
      </a>
      <a data-arcade-account href={authenticated ? '/my-work/' : loginHref} onClick={onAccount}>
        {authenticated ? 'My work' : 'CUNY Login'}
      </a>
    </nav>
  );
}
