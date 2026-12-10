import { memo, useState } from 'react';
import { avatarUrl, isAvatarRef } from '../../shared/avatar';
import { initials } from '../lib/initials';

interface AvatarFaceProps {
  name: string;
  /** Profile photo ref; anything else (unset, malformed) shows initials. */
  avatar?: string | null;
}

/**
 * The inside of an avatar circle: initials, with the profile photo laid over them when there is
 * one. The initials stay underneath, so nothing is blank while the photo loads or if it fails.
 * The parent needs `position: relative` and `overflow: hidden` (see .avatar-img).
 */
export const AvatarFace = memo(function AvatarFace({ name, avatar }: AvatarFaceProps) {
  const [failedRef, setFailedRef] = useState<string | null>(null);
  const showPhoto = isAvatarRef(avatar) && failedRef !== avatar;
  return (
    <>
      {initials(name)}
      {showPhoto && (
        <img
          className="avatar-img"
          src={avatarUrl(avatar)}
          alt=""
          draggable={false}
          onError={() => setFailedRef(avatar)}
        />
      )}
    </>
  );
});
