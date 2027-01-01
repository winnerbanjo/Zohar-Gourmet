// Product photos are stored as data URLs by the current API. Keep each upload
// small enough for a serverless request and for quick loading on mobile.
export function prepareProductImage(file) {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) return reject(new Error('Choose an image file.'));
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read this image. Try a JPG or PNG.'));
    };
    image.onload = () => {
      URL.revokeObjectURL(url);
      try {
        const canvas = document.createElement('canvas');
        let scale = Math.min(1, 1200 / Math.max(image.width, image.height));
        let result = '';
        for (let attempt = 0; attempt < 5; attempt += 1) {
          canvas.width = Math.max(1, Math.round(image.width * scale));
          canvas.height = Math.max(1, Math.round(image.height * scale));
          const context = canvas.getContext('2d');
          context.fillStyle = '#fff';
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(image, 0, 0, canvas.width, canvas.height);
          result = canvas.toDataURL('image/jpeg', attempt < 2 ? 0.78 : 0.65);
          if (result.length <= 700_000) break;
          scale *= 0.75;
        }
        if (result.length > 700_000) throw new Error('Image is too large. Try a smaller photo.');
        resolve(result);
      } catch (error) { reject(error); }
    };
    image.src = url;
  });
}
