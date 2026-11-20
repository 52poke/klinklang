FROM node:lts

WORKDIR /app

RUN npm i -g pnpm@11

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/klinklang-domain/package.json packages/klinklang-domain/
COPY packages/klinklang-prisma/package.json packages/klinklang-prisma/
COPY packages/klinklang-server/package.json packages/klinklang-server/
COPY packages/klinklang-client/package.json packages/klinklang-client/
RUN pnpm install --frozen-lockfile

COPY . .

ENV NODE_ENV=production
RUN pnpm build

EXPOSE 3000
VOLUME ["/app/config.json", "/app/workflow.yml"]

CMD [ "pnpm", "serve" ]
