.PHONY: install build test e2e all load docker k8s-apply

install:
	npm ci

build:
	npm run build

test:
	npm test

e2e:
	npm run test:e2e

all:
	npm run test:all

load:
	npm run load:smoke

docker:
	docker build -t beaconlab:latest .

k8s-apply:
	kubectl apply -f k8s/beaconlab.yaml
