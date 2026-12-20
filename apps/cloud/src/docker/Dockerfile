# The build stages' base image has no default: the cloud component passes its required build.nodeImage option as NODE_IMAGE
ARG NODE_IMAGE
FROM ${NODE_IMAGE} AS base

#
# Builder stage
#
FROM ${NODE_IMAGE} AS server-builder

# Create app directory
WORKDIR /app

# Copy files from server
COPY ./server.zip /app/server.zip

# Unzip the server application
RUN unzip -o server.zip -d /app && \
	rm server.zip

#
# Runner stage
#
# Runtime image, pinned by digest so a rebuild runs the same Node.js
FROM gcr.io/distroless/nodejs24-debian12@sha256:61f4f4341db81820c24ce771b83d202eb6452076f58628cd536cc7d94a10978b AS server-runner

# Create app directory
WORKDIR /app

# Copy the built application from the builder stage
COPY --from=server-builder /app /app

# Set port
EXPOSE 8080
ENV APP_LISTEN_PORT 8080

# Start the application
CMD [ "main.cjs" ]
