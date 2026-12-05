FROM node:22-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY . .

EXPOSE 3000

VOLUME ["/app/data"]

CMD ["npm", "start"]
